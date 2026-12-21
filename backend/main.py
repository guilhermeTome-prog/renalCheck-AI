import hmac
import json
import os
import re
import sqlite3
import time
import unicodedata
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, RedirectResponse, Response
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"
DB_PATH = BASE_DIR / "backend" / "renalcheck.db"

load_dotenv(BASE_DIR / ".env")


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def sanitize_perfil(perfil_id: Optional[str]) -> str:
    raw = (perfil_id or "padrao").strip().lower()
    cleaned = re.sub(r"[^a-z0-9_-]", "", raw)
    return cleaned[:40] or "padrao"


def parse_bool_env(name: str, default: bool = False) -> bool:
    raw = os.getenv(name, "")
    if not raw.strip():
        return default
    return raw.strip().lower() in ("1", "true", "sim", "yes", "on")


GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip()
MAX_FILE_BYTES = 20 * 1024 * 1024  # 20 MB (limite seguro para envio inline)

# Configurações opcionais para simulação remota (5G / Wi-Fi externo)
MODO_REMOTO = parse_bool_env("MODO_REMOTO", False)
APP_PERFIL_CONVIDADO = sanitize_perfil(os.getenv("APP_PERFIL_CONVIDADO", "colega_teste"))
APP_ACCESS_CODE = os.getenv("APP_ACCESS_CODE", "").strip()
PERFIS_BLOQUEADOS = {
    sanitize_perfil(p)
    for p in os.getenv("PERFIS_BLOQUEADOS", "").split(",")
    if p.strip()
}
if MODO_REMOTO and not PERFIS_BLOQUEADOS:
    PERFIS_BLOQUEADOS = {"padrao"}

try:
    IA_RATE_LIMIT_POR_MIN = max(1, int(os.getenv("IA_RATE_LIMIT_POR_MIN", "12")))
except ValueError:
    IA_RATE_LIMIT_POR_MIN = 12

ALLOWED_MIMES = {
    "application/pdf",
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
}

NO_CACHE = {"Cache-Control": "no-cache, no-store, must-revalidate"}
_RATE_BUCKETS: dict[str, deque[float]] = defaultdict(deque)


# ---------------------------------------------------------------------------
# Banco de dados SQLite (com isolamento por perfil_id e deduplicação)
# ---------------------------------------------------------------------------

def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with get_conn() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS exames (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                perfil_id TEXT NOT NULL DEFAULT 'padrao',
                data_coleta TEXT NOT NULL,
                codigo_exame TEXT NOT NULL,
                nome_exibicao TEXT NOT NULL,
                valor_num REAL,
                valor_texto TEXT,
                unidade TEXT,
                ref_min REAL,
                ref_max REAL,
                ref_texto TEXT,
                observacao TEXT,
                criado_em TEXT NOT NULL,
                UNIQUE(perfil_id, data_coleta, codigo_exame)
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_exames_perfil_data
            ON exames(perfil_id, data_coleta DESC)
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS setpoints (
                perfil_id TEXT PRIMARY KEY,
                potassio_alerta REAL NOT NULL DEFAULT 5.5,
                potassio_critico REAL NOT NULL DEFAULT 6.5,
                fosforo_alerta REAL NOT NULL DEFAULT 5.0,
                sodio_min REAL NOT NULL DEFAULT 132.0,
                sodio_max REAL NOT NULL DEFAULT 143.0,
                calcio_min REAL NOT NULL DEFAULT 8.3,
                sodio_rotulo_solido_100g REAL NOT NULL DEFAULT 600.0,
                sodio_rotulo_liquido_100ml REAL NOT NULL DEFAULT 300.0,
                atualizado_em TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS historico_alimentos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                perfil_id TEXT NOT NULL DEFAULT 'padrao',
                produto TEXT NOT NULL,
                origem_leitura TEXT,
                tipo_alimento TEXT,
                classificacao TEXT,
                veredito_pessoal TEXT,
                sodio_mg_por_100 REAL,
                potassio_mg_por_100 REAL,
                fosforo_mg_por_100 REAL,
                aditivos_fosfato TEXT,
                aditivos_potassio TEXT,
                usou_exames INTEGER NOT NULL DEFAULT 0,
                criado_em TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE INDEX IF NOT EXISTS idx_hist_alimentos_perfil_data
            ON historico_alimentos(perfil_id, id DESC)
            """
        )
        conn.commit()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="RenalCheck AI", version="3.0.0", lifespan=lifespan)


# ---------------------------------------------------------------------------
# Segurança, isolamento de perfil e rate limit simples em memória
# ---------------------------------------------------------------------------

def verificar_codigo_acesso(x_access_code: Optional[str]) -> None:
    if not APP_ACCESS_CODE:
        return
    informado = (x_access_code or "").strip()
    if not informado or not hmac.compare_digest(informado, APP_ACCESS_CODE):
        raise HTTPException(
            status_code=401,
            detail="Código de acesso inválido ou ausente.",
        )


def resolver_perfil_permitido(
    x_perfil_id: Optional[str],
    x_access_code: Optional[str] = None,
) -> str:
    verificar_codigo_acesso(x_access_code)
    perfil = sanitize_perfil(x_perfil_id)
    if perfil in PERFIS_BLOQUEADOS:
        raise HTTPException(
            status_code=403,
            detail=(
                f"O perfil '{perfil}' está protegido durante o modo remoto. "
                f"Use o link de teste (?perfil={APP_PERFIL_CONVIDADO})."
            ),
        )
    return perfil


def verificar_rate_limit(request: Request, perfil: str) -> None:
    ip = (
        request.headers.get("cf-connecting-ip")
        or (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
        or (request.client.host if request.client else "local")
    )
    chave = f"{ip}:{perfil}"
    agora = time.monotonic()
    janela = 60.0
    fila = _RATE_BUCKETS[chave]
    while fila and (agora - fila[0]) > janela:
        fila.popleft()
    if len(fila) >= IA_RATE_LIMIT_POR_MIN:
        raise HTTPException(
            status_code=429,
            detail=(
                f"Limite temporário de {IA_RATE_LIMIT_POR_MIN} análises por minuto atingido. "
                "Aguarde alguns segundos e tente novamente."
            ),
        )
    fila.append(agora)


def get_setpoints_row(perfil_id: str) -> dict[str, Any]:
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM setpoints WHERE perfil_id = ?", (perfil_id,)
        ).fetchone()
        if row:
            return dict(row)
        now = utc_now_iso()
        conn.execute(
            "INSERT OR IGNORE INTO setpoints (perfil_id, atualizado_em) VALUES (?, ?)",
            (perfil_id, now),
        )
        conn.commit()
        row = conn.execute(
            "SELECT * FROM setpoints WHERE perfil_id = ?", (perfil_id,)
        ).fetchone()
        return dict(row)


class SetpointsUpdate(BaseModel):
    potassio_alerta: float = Field(gt=0, lt=15)
    potassio_critico: float = Field(gt=0, lt=15)
    fosforo_alerta: float = Field(gt=0, lt=30)
    sodio_min: float = Field(gt=50, lt=200)
    sodio_max: float = Field(gt=50, lt=200)
    calcio_min: float = Field(gt=0, lt=20)
    sodio_rotulo_solido_100g: float = Field(gt=0, lt=5000)
    sodio_rotulo_liquido_100ml: float = Field(gt=0, lt=5000)


# ---------------------------------------------------------------------------
# Normalização, parsing brasileiro e guardrails para laudos laboratoriais
# ---------------------------------------------------------------------------

def sem_acento(texto: str) -> str:
    norm = unicodedata.normalize("NFKD", texto or "")
    return norm.encode("ascii", "ignore").decode("ascii").lower().strip()


SOROLOGIAS_CODIGOS = {"anti_hbs", "hbsag", "anti_hcv", "anti_hiv"}

ZERO_IMPOSSIVEL = {
    "potassio",
    "fosforo",
    "sodio",
    "calcio_total",
    "calcio_corrigido",
    "calcio_ionico",
    "albumina",
    "creatinina",
    "hemoglobina",
    "hematocrito",
    "plaquetas",
    "leucocitos",
    "ureia_pre_hd",
    "ureia_pos_hd",
    "ureia",
    "tempo_protrombina",
    "peso_seco_bia",
    "ktv",
    "magnesio",
    "glicose",
    "hemoglobina_glicada",
}

EXAMES_META = {
    "potassio": ("Potássio", "mEq/L"),
    "fosforo": ("Fósforo", "mg/dL"),
    "calcio_total": ("Cálcio Total", "mg/dL"),
    "calcio_corrigido": ("Cálcio Corrigido", "mg/dL"),
    "calcio_ionico": ("Cálcio Iônico", "mmol/L"),
    "albumina": ("Albumina", "g/dL"),
    "sodio": ("Sódio", "mEq/L"),
    "creatinina": ("Creatinina", "mg/dL"),
    "ureia_pre_hd": ("Ureia pré-HD", "mg/dL"),
    "ureia_pos_hd": ("Ureia pós-HD", "mg/dL"),
    "ureia": ("Ureia", "mg/dL"),
    "ktv": ("Kt/V", ""),
    "ktv_equilibrado": ("Kt/V Equilibrado", ""),
    "ktv_std": ("Kt/V Standard", ""),
    "urr": ("URR", "%"),
    "pna": ("PNA", "g/kg/dia"),
    "hemoglobina": ("Hemoglobina", "g/dL"),
    "hematocrito": ("Hematócrito", "%"),
    "leucocitos": ("Leucócitos", "/mm³"),
    "plaquetas": ("Plaquetas", "/mm³"),
    "bastonetes": ("Bastonetes", "%"),
    "ferritina": ("Ferritina", "ng/mL"),
    "ferro": ("Ferro Sérico", "µg/dL"),
    "saturacao_transferrina": ("Saturação de Transferrina", "%"),
    "pth": ("PTH", "pg/mL"),
    "fosfatase_alcalina": ("Fosfatase Alcalina", "U/L"),
    "vitamina_d_25oh": ("Vitamina D (25-OH)", "ng/mL"),
    "magnesio": ("Magnésio", "mg/dL"),
    "bicarbonato": ("Bicarbonato", "mEq/L"),
    "acido_urico": ("Ácido Úrico", "mg/dL"),
    "glicose": ("Glicose", "mg/dL"),
    "hemoglobina_glicada": ("Hemoglobina Glicada (HbA1c)", "%"),
    "tgp_alt": ("TGP (ALT)", "U/L"),
    "tgo_ast": ("TGO (AST)", "U/L"),
    "tempo_protrombina": ("Tempo de Protrombina", "s"),
    "peso_seco_bia": ("Peso Seco Bia (NH)", "kg"),
    "anti_hbs": ("Anti-HBs", "UI/mL"),
    "hbsag": ("HBsAg", ""),
    "anti_hcv": ("Anti-HCV", ""),
    "anti_hiv": ("Anti-HIV", ""),
}


def classificar_exame(nome_bruto: str) -> tuple[str, str, str]:
    s = re.sub(r"\s+", " ", sem_acento(nome_bruto))

    if "anti-hbs" in s or "anti hbs" in s or "antihbs" in s:
        return "anti_hbs", *EXAMES_META["anti_hbs"]
    if "hbsag" in s:
        return "hbsag", *EXAMES_META["hbsag"]
    if "anti-hcv" in s or "anti hcv" in s or "antihcv" in s:
        return "anti_hcv", *EXAMES_META["anti_hcv"]
    if "anti-hiv" in s or "anti hiv" in s or "antihiv" in s:
        return "anti_hiv", *EXAMES_META["anti_hiv"]

    if "ureia" in s or "ureja" in s or "urea" in s:
        if "pos" in s:
            return "ureia_pos_hd", *EXAMES_META["ureia_pos_hd"]
        if "pre" in s:
            return "ureia_pre_hd", *EXAMES_META["ureia_pre_hd"]
        return "ureia", *EXAMES_META["ureia"]

    if "calcio" in s:
        if "corrig" in s:
            return "calcio_corrigido", *EXAMES_META["calcio_corrigido"]
        if "ionic" in s or "ioniz" in s:
            return "calcio_ionico", *EXAMES_META["calcio_ionico"]
        return "calcio_total", *EXAMES_META["calcio_total"]

    if "kt/v" in s or "ktv" in s:
        if "eq" in s:
            return "ktv_equilibrado", *EXAMES_META["ktv_equilibrado"]
        if "std" in s or "padrao" in s:
            return "ktv_std", *EXAMES_META["ktv_std"]
        return "ktv", *EXAMES_META["ktv"]

    if "fosfatase" in s:
        return "fosfatase_alcalina", *EXAMES_META["fosfatase_alcalina"]
    if "hemoglobina glicada" in s or "hba1c" in s or "a1c" in s:
        return "hemoglobina_glicada", *EXAMES_META["hemoglobina_glicada"]
    if "saturacao" in s and "transferrina" in s:
        return "saturacao_transferrina", *EXAMES_META["saturacao_transferrina"]

    if "potassio" in s:
        return "potassio", *EXAMES_META["potassio"]
    if "fosforo" in s or "fosfato" in s:
        return "fosforo", *EXAMES_META["fosforo"]
    if "sodio" in s:
        return "sodio", *EXAMES_META["sodio"]
    if "creatinina" in s:
        return "creatinina", *EXAMES_META["creatinina"]
    if "albumina" in s:
        return "albumina", *EXAMES_META["albumina"]
    if "hemoglobina" in s:
        return "hemoglobina", *EXAMES_META["hemoglobina"]
    if "hematocrito" in s:
        return "hematocrito", *EXAMES_META["hematocrito"]
    if "plaqueta" in s:
        return "plaquetas", *EXAMES_META["plaquetas"]
    if "leucocito" in s:
        return "leucocitos", *EXAMES_META["leucocitos"]
    if "bastonete" in s or "bastoinete" in s:
        return "bastonetes", *EXAMES_META["bastonetes"]
    if "ferritina" in s:
        return "ferritina", *EXAMES_META["ferritina"]
    if re.search(r"\bferro\b", s):
        return "ferro", *EXAMES_META["ferro"]
    if "magnesio" in s:
        return "magnesio", *EXAMES_META["magnesio"]
    if "bicarbonato" in s:
        return "bicarbonato", *EXAMES_META["bicarbonato"]
    if "acido urico" in s:
        return "acido_urico", *EXAMES_META["acido_urico"]
    if "glicose" in s or "glicemia" in s:
        return "glicose", *EXAMES_META["glicose"]
    if "protrombina" in s or s == "tp":
        return "tempo_protrombina", *EXAMES_META["tempo_protrombina"]
    if "peso seco" in s:
        return "peso_seco_bia", *EXAMES_META["peso_seco_bia"]
    if re.search(r"\burr\b", s):
        return "urr", *EXAMES_META["urr"]
    if re.search(r"\bpna\b", s):
        return "pna", *EXAMES_META["pna"]
    if re.search(r"\bpth\b", s) or "paratormonio" in s:
        return "pth", *EXAMES_META["pth"]
    if "vitamina d" in s or "25-hidroxi" in s or "25 oh" in s or "25oh" in s:
        return "vitamina_d_25oh", *EXAMES_META["vitamina_d_25oh"]
    if re.search(r"\btgp\b", s) or re.search(r"\balt\b", s) or "alanina" in s:
        return "tgp_alt", *EXAMES_META["tgp_alt"]
    if re.search(r"\btgo\b", s) or re.search(r"\bast\b", s) or "aspartato" in s:
        return "tgo_ast", *EXAMES_META["tgo_ast"]

    slug = re.sub(r"[^a-z0-9]+", "_", s).strip("_")[:48] or "outro"
    return slug, nome_bruto.strip()[:80], ""


def converter_numero_br(texto: Any) -> Optional[float]:
    if texto is None:
        return None
    s = str(texto).strip()
    if not s:
        return None
    match = re.search(r"-?\d[\d.,]*", s)
    if not match:
        return None
    num = match.group(0)
    if "." in num and "," in num:
        num = num.replace(".", "").replace(",", ".")
    elif "," in num:
        num = num.replace(",", ".")
    elif re.match(r"^-?\d{1,3}(\.\d{3})+$", num):
        num = num.replace(".", "")
    try:
        return float(num)
    except ValueError:
        return None


def normalizar_data(data_raw: str) -> Optional[str]:
    s = (data_raw or "").strip()
    if re.match(r"^\d{4}-\d{2}-\d{2}$", s):
        return s
    m = re.match(r"^(\d{2})[/\-](\d{2})[/\-](\d{4})$", s)
    if m:
        return f"{m.group(3)}-{m.group(2)}-{m.group(1)}"
    return None


def parse_referencia(ref_bruta: str) -> tuple[Optional[float], Optional[float], str]:
    txt = (ref_bruta or "").strip()
    if not txt:
        return None, None, ""
    if "$" in txt:
        primeiro = re.search(r"(\d[\d.,]*)\s*a\s*\$", txt, flags=re.IGNORECASE)
        if primeiro:
            lim_inf = converter_numero_br(primeiro.group(1))
            return lim_inf, None, f"Limite inf. {primeiro.group(1)} (sup. ilegível no PDF)"
        return None, None, "Referência truncada no PDF"

    m_faixa = re.search(r"(\d[\d.,]*)\s*(?:a|ate|até|-|–)\s*(\d[\d.,]*)", txt, flags=re.IGNORECASE)
    if m_faixa:
        vmin = converter_numero_br(m_faixa.group(1))
        vmax = converter_numero_br(m_faixa.group(2))
        if vmin is not None and vmax is not None and vmin < vmax:
            return vmin, vmax, txt[:120]
    m_ate = re.search(r"(?:ate|até|<|<=|≤)\s*(\d[\d.,]*)", txt, flags=re.IGNORECASE)
    if m_ate:
        return None, converter_numero_br(m_ate.group(1)), txt[:120]
    m_min = re.search(r"(?:>|>=|≥)\s*(\d[\d.,]*)", txt, flags=re.IGNORECASE)
    if m_min:
        return converter_numero_br(m_min.group(1)), None, txt[:120]
    return None, None, txt[:120]


def normalizar_escala(
    codigo: str, valor: float, unidade: str
) -> tuple[float, str, str]:
    obs = ""
    if codigo == "plaquetas" and 0 < valor < 1000:
        valor = round(valor * 1000, 0)
        unidade = "/mm³"
        obs = "Escala ajustada de mil/mm³ para /mm³"
    elif codigo == "peso_seco_bia" and valor > 1000:
        valor = round(valor / 1000, 2)
        unidade = "kg"
        obs = "Escala ajustada de gramas para kg"
    return valor, unidade, obs


# ---------------------------------------------------------------------------
# Detecção determinística de aditivos (alinhada ao app-v5.js / INS / E)
# ---------------------------------------------------------------------------

PADROES_FOSFATO = [
    (r"acido\s+fosforico", "ácido fosfórico"),
    (r"tripolifosfat\w*", "tripolifosfato"),
    (r"polifosfat\w*", "polifosfato"),
    (r"pirofosfat\w*", "pirofosfato"),
    (r"metafosfat\w*", "metafosfato"),
    (r"ortofosfat\w*", "ortofosfato"),
    (r"difosfat\w*", "difosfato"),
    (r"trifosfat\w*", "trifosfato"),
    (r"fosfato\s+dissodico", "fosfato dissódico"),
    (r"fosfato\s+monossodico", "fosfato monossódico"),
    (r"fosfato\s+de\s+calcio", "fosfato de cálcio"),
    (r"fosfat\w*", "fosfato"),
    (r"\b(?:ins|e)\s*338\b", "INS 338 (ácido fosfórico)"),
    (r"\b(?:ins|e)\s*339\b", "INS 339 (fosfato de sódio)"),
    (r"\b(?:ins|e)\s*340\b", "INS 340 (fosfato de potássio)"),
    (r"\b(?:ins|e)\s*341\b", "INS 341 (fosfato de cálcio)"),
    (r"\b(?:ins|e)\s*343\b", "INS 343 (fosfato de magnésio)"),
    (r"\b(?:ins|e)\s*450\b", "INS 450 (difosfato/pirofosfato)"),
    (r"\b(?:ins|e)\s*451\b", "INS 451 (trifosfato)"),
    (r"\b(?:ins|e)\s*452\b", "INS 452 (polifosfato)"),
]

PADROES_POTASSIO_OCULTO = [
    (r"cloreto\s+de\s+potassio", "cloreto de potássio"),
    (r"sorbato\s+de\s+potassio", "sorbato de potássio"),
    (r"citrato\s+de\s+potassio|citrato\s+tri-?potassico", "citrato de potássio"),
    (r"fosfato\s+de\s+potassio", "fosfato de potássio"),
    (r"bicarbonato\s+de\s+potassio", "bicarbonato de potássio"),
    (r"aces{1,2}ulfame\s+de\s+potassio", "acesulfame de potássio"),
    (r"metabissulfito\s+de\s+potassio", "metabissulfito de potássio"),
    (r"bissulfito\s+de\s+potassio", "bissulfito de potássio"),
    (r"sulfito\s+de\s+potassio", "sulfito de potássio"),
    (r"\bsal\s+light\b|\bsal\s+diet\b|\bsal\s+hipossodico\b", "sal light/diet/hipossódico"),
    (r"\b(?:ins|e)\s*202\b", "INS 202 (sorbato de potássio)"),
    (r"\b(?:ins|e)\s*224\b", "INS 224 (metabissulfito de potássio)"),
    (r"\b(?:ins|e)\s*225\b", "INS 225 (sulfito de potássio)"),
    (r"\b(?:ins|e)\s*332\b", "INS 332 (citrato de potássio)"),
    (r"\b(?:ins|e)\s*340\b", "INS 340 (fosfato de potássio)"),
    (r"\b(?:ins|e)\s*508\b", "INS 508 (cloreto de potássio)"),
    (r"\b(?:ins|e)\s*950\b", "INS 950 (acesulfame de potássio)"),
]


def analisar_ingredientes_local(ingredientes: str) -> tuple[list[str], list[str]]:
    norm = sem_acento(ingredientes)
    hits_fosf: list[str] = []
    hits_pot: list[str] = []
    if not norm:
        return hits_fosf, hits_pot

    achou_fosfato_especifico = False
    for pat, label in PADROES_FOSFATO:
        if label == "fosfato" and achou_fosfato_especifico:
            continue
        if re.search(pat, norm):
            if label not in hits_fosf:
                hits_fosf.append(label)
            if label != "fosfato" and "fosfat" in label:
                achou_fosfato_especifico = True

    for pat, label in PADROES_POTASSIO_OCULTO:
        if re.search(pat, norm) and label not in hits_pot:
            hits_pot.append(label)

    return hits_fosf, hits_pot


# ---------------------------------------------------------------------------
# Resumo numérico anônimo do perfil (para cruzar foto/rótulo × exames)
# ---------------------------------------------------------------------------

def calcular_produtos_ca_p(registros: list[dict[str, Any]]) -> list[dict[str, Any]]:
    por_data: dict[str, dict[str, float]] = {}
    for r in registros:
        if r["valor_num"] is None:
            continue
        if r["codigo_exame"] in ("calcio_total", "fosforo"):
            por_data.setdefault(r["data_coleta"], {})[r["codigo_exame"]] = r["valor_num"]

    return [
        {
            "data_coleta": dt,
            "ca_total": vals["calcio_total"],
            "fosforo": vals["fosforo"],
            "produto_ca_p": round(vals["calcio_total"] * vals["fosforo"], 2),
        }
        for dt, vals in sorted(por_data.items(), reverse=True)
        if "calcio_total" in vals and "fosforo" in vals
    ]


def obter_contexto_exames(perfil: str) -> dict[str, Any]:
    sp = get_setpoints_row(perfil)
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT * FROM exames
            WHERE perfil_id = ?
            ORDER BY data_coleta DESC, nome_exibicao ASC
            """,
            (perfil,),
        ).fetchall()

    registros = [dict(r) for r in rows]
    ultimos_map: dict[str, dict[str, Any]] = {}
    for r in registros:
        if r["codigo_exame"] not in ultimos_map:
            ultimos_map[r["codigo_exame"]] = r

    produtos_ca_p = calcular_produtos_ca_p(registros)
    ca_p_recente = produtos_ca_p[0]["produto_ca_p"] if produtos_ca_p else None

    alvos = (
        "potassio",
        "fosforo",
        "sodio",
        "calcio_total",
        "calcio_corrigido",
        "ureia_pre_hd",
        "ureia_pos_hd",
        "ureia",
        "albumina",
        "creatinina",
    )
    linhas: list[str] = []
    for codigo in alvos:
        ex = ultimos_map.get(codigo)
        if ex and ex.get("valor_num") is not None:
            linhas.append(
                f"- {ex.get('nome_exibicao')}: {ex.get('valor_num')} {ex.get('unidade', '')} "
                f"(coleta {ex.get('data_coleta')})"
            )
    if ca_p_recente is not None:
        linhas.append(f"- Produto Ca x P mais recente: {ca_p_recente}")

    if not linhas:
        resumo_texto = "Nenhum exame salvo ainda para este perfil."
    else:
        resumo_texto = "\n".join(linhas)

    resumo_texto += (
        f"\nMetas configuradas: potassio_alerta={sp['potassio_alerta']}, "
        f"potassio_critico={sp['potassio_critico']}, "
        f"fosforo_alerta={sp['fosforo_alerta']}, "
        f"sodio_min={sp['sodio_min']}, sodio_max={sp['sodio_max']}, "
        f"sodio_rotulo_solido_100g={sp['sodio_rotulo_solido_100g']}, "
        f"sodio_rotulo_liquido_100ml={sp['sodio_rotulo_liquido_100ml']}."
    )

    return {
        "setpoints": sp,
        "registros": registros,
        "ultimos_map": ultimos_map,
        "produtos_ca_p": produtos_ca_p,
        "ca_p_recente": ca_p_recente,
        "total_registros": len(registros),
        "resumo_texto": resumo_texto,
    }


# ---------------------------------------------------------------------------
# Integração Gemini API (google-genai + response_json_schema plano)
# ---------------------------------------------------------------------------

SCHEMA_EXAME = {
    "type": "object",
    "properties": {
        "tipo_documento": {
            "type": "string",
            "description": "laudo_individual, historico_consolidado ou imagem_laudo",
        },
        "data_pedido_ignorada": {
            "type": "string",
            "description": "Data do pedido/cadastro se diferente da coleta (YYYY-MM-DD ou vazio)",
        },
        "observacoes_leitura": {
            "type": "string",
            "description": "Alertas de paginas truncadas, ilegíveis ou erro de OCR",
        },
        "exames": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "data_coleta": {
                        "type": "string",
                        "description": "SEMPRE a Data Coleta em YYYY-MM-DD (nunca a data do pedido).",
                    },
                    "nome_bruto": {
                        "type": "string",
                        "description": "Nome exato do exame no laudo (ex: UREIA pós hemodiálise, POTÁSSIO, Cálcio Corrigido).",
                    },
                    "valor_bruto": {
                        "type": "string",
                        "description": "Resultado bruto como escrito (ex: 6,4 ou 11,00 SEGUNDOS ou 0000056,70).",
                    },
                    "unidade": {"type": "string"},
                    "ref_bruta": {"type": "string"},
                },
                "required": ["data_coleta", "nome_bruto", "valor_bruto"],
            },
        },
    },
    "required": ["tipo_documento", "exames"],
}

SCHEMA_ROTULO = {
    "type": "object",
    "properties": {
        "produto": {"type": "string"},
        "alimento_identificado": {
            "type": "string",
            "description": "Nome curto e claro do produto, fruta, bebida ou prato.",
        },
        "origem_leitura": {
            "type": "string",
            "description": "Use exatamente 'rotulo' ou 'alimento_sem_rotulo'.",
        },
        "tipo_alimento": {"type": "string", "description": "solido ou liquido"},
        "porcao_texto": {"type": "string"},
        "sodio_mg_por_100": {
            "type": "number",
            "description": "mg de sodio por 100 g ou 100 ml. Use -1 se nao informado.",
        },
        "sodio_mg_porcao": {
            "type": "number",
            "description": "mg de sodio por porcao. Use -1 se nao informado.",
        },
        "potassio_mg_por_100": {
            "type": "number",
            "description": "mg de potassio por 100 g ou 100 ml. Use -1 se nao informado.",
        },
        "fosforo_mg_por_100": {
            "type": "number",
            "description": "mg de fosforo por 100 g ou 100 ml. Use -1 se nao informado.",
        },
        "ingredientes_texto": {
            "type": "string",
            "description": "Lista fiel de ingredientes ou 'Alimento sem rotulo visivel'.",
        },
        "veredito_pessoal": {
            "type": "string",
            "description": "Use exatamente MAIS_SEGURO, VERIFICAR, MODERAR ou EVITAR.",
        },
        "veredito_titulo": {
            "type": "string",
            "description": "Titulo curto em portugues, ex.: Melhor evitar agora.",
        },
        "motivos": {
            "type": "array",
            "items": {"type": "string"},
        },
        "explicacao_simples": {
            "type": "string",
            "description": "2 frases calmas e diretas ligando o alimento aos exames salvos.",
        },
        "alternativa_sugerida": {
            "type": "string",
            "description": "1 sugestao pratica para conversar com a equipe renal.",
        },
        "texto_voz": {
            "type": "string",
            "description": "Frase pronta para leitura em voz alta para idosos, sem siglas ou abreviacoes tecnicas.",
        },
        "resumo_educativo": {"type": "string"},
    },
    "required": [
        "produto",
        "alimento_identificado",
        "origem_leitura",
        "tipo_alimento",
        "ingredientes_texto",
        "sodio_mg_por_100",
        "veredito_pessoal",
    ],
}


def get_gemini_client() -> genai.Client:
    if not GEMINI_API_KEY:
        raise HTTPException(
            status_code=500,
            detail="GEMINI_API_KEY não configurada no arquivo .env.",
        )
    return genai.Client(api_key=GEMINI_API_KEY)


def chamar_gemini_json(
    file_bytes: bytes, mime_type: str, prompt: str, json_schema: dict[str, Any]
) -> dict[str, Any]:
    import time
    from google.genai import errors as genai_errors

    client = get_gemini_client()

    # Modelo do .env primeiro, depois fallbacks estáveis multimodais com Free Tier
    candidatos_brutos = [
        GEMINI_MODEL,
        "gemini-3.6-flash",
        "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
    ]
    modelos: list[str] = []
    for m in candidatos_brutos:
        nome = (m or "").strip()
        if nome and nome not in modelos:
            modelos.append(nome)

    config_kwargs: dict[str, Any] = {
        "response_mime_type": "application/json",
        "response_json_schema": json_schema,
        "max_output_tokens": 8192,
    }
    # Desliga retries internos do SDK para não empilhar espera com o nosso fallback
    if hasattr(types, "HttpOptions") and hasattr(types, "HttpRetryOptions"):
        config_kwargs["http_options"] = types.HttpOptions(
            retry_options=types.HttpRetryOptions(attempts=1)
        )
    config = types.GenerateContentConfig(**config_kwargs)

    contents = [
        types.Part.from_bytes(data=file_bytes, mime_type=mime_type),
        prompt,
    ]

    response = None
    modelo_usado = modelos[0]
    ultimo_erro: Exception | None = None
    codigos_transitorios = {408, 429, 500, 502, 503, 504}

    for modelo in modelos:
        modelo_usado = modelo
        for tentativa in range(2):
            try:
                response = client.models.generate_content(
                    model=modelo,
                    contents=contents,
                    config=config,
                )
                break
            except Exception as exc:
                ultimo_erro = exc
                status = (
                    exc.code
                    if isinstance(exc, genai_errors.APIError)
                    else getattr(exc, "code", None)
                )
                txt = str(exc).upper()
                eh_nao_encontrado = status == 404 or "NOT_FOUND" in txt
                eh_transitorio = (
                    status in codigos_transitorios
                    or "UNAVAILABLE" in txt
                    or "503" in txt
                    or "429" in txt
                    or "RESOURCE_EXHAUSTED" in txt
                    or "DEADLINE" in txt
                    or "OVERLOADED" in txt
                )
                print(
                    f"[ERRO GEMINI] model={modelo} tentativa={tentativa + 1} "
                    f"mime={mime_type} bytes={len(file_bytes)} erro={exc!r}",
                    flush=True,
                )
                if eh_nao_encontrado:
                    break
                if not eh_transitorio:
                    raise HTTPException(
                        status_code=500,
                        detail=f"Falha ao chamar Gemini ({modelo}): {exc}",
                    ) from exc
                if tentativa == 0:
                    time.sleep(1.5)
        if response is not None:
            break

    if response is None:
        raise HTTPException(
            status_code=500,
            detail=(
                f"Falha ao chamar Gemini "
                f"(modelos tentados: {', '.join(modelos)}): {ultimo_erro}"
            ),
        ) from ultimo_erro

    raw = (response.text or "").strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)

    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        print(
            f"[ERRO JSON GEMINI] model={modelo_usado} mime={mime_type} "
            f"bytes={len(file_bytes)} raw={raw[:500]!r} erro={exc!r}",
            flush=True,
        )
        raise HTTPException(
            status_code=500,
            detail=f"Resposta da IA veio fora do formato JSON esperado: {exc}",
        ) from exc


async def ler_upload_validado(arquivo: UploadFile) -> tuple[bytes, str]:
    mime = (arquivo.content_type or "").lower().strip()
    nome = (arquivo.filename or "").lower()
    if mime in ("application/octet-stream", "", "binary/octet-stream"):
        if nome.endswith(".pdf"):
            mime = "application/pdf"
        elif nome.endswith((".jpg", ".jpeg")):
            mime = "image/jpeg"
        elif nome.endswith(".png"):
            mime = "image/png"
        elif nome.endswith(".webp"):
            mime = "image/webp"
        elif nome.endswith(".heic"):
            mime = "image/heic"
        elif nome.endswith(".heif"):
            mime = "image/heif"
    if mime == "application/x-pdf":
        mime = "application/pdf"
    if mime == "image/jpg":
        mime = "image/jpeg"

    if mime not in ALLOWED_MIMES:
        raise HTTPException(
            status_code=400,
            detail=f"Tipo de arquivo não suportado ({mime or 'desconhecido'}). Envie PDF ou imagem.",
        )

    file_bytes = await arquivo.read()
    if not file_bytes:
        raise HTTPException(status_code=400, detail="O arquivo enviado está vazio.")
    if len(file_bytes) > MAX_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail="Arquivo acima de 20 MB. Envie apenas a página da coleta mais recente ou comprima o PDF.",
        )
    return file_bytes, mime


# ---------------------------------------------------------------------------
# Rotas estáticas e utilitárias
# ---------------------------------------------------------------------------

@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "index.html", headers=NO_CACHE)


@app.get("/teste")
def redirect_teste() -> RedirectResponse:
    return RedirectResponse(url=f"/?perfil={APP_PERFIL_CONVIDADO}", status_code=302)


@app.get("/app.js")
def serve_app_js() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "app.js",
        media_type="application/javascript",
        headers=NO_CACHE,
    )


@app.get("/manifest.json")
def serve_manifest() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "manifest.json", media_type="application/manifest+json")


@app.get("/favicon.ico")
def serve_favicon() -> Response:
    return Response(status_code=204)


@app.get("/api/health")
def health_check() -> dict[str, Any]:
    return {
        "status": "ok",
        "versao": app.version,
        "modelo": GEMINI_MODEL,
        "chave_configurada": bool(GEMINI_API_KEY),
        "modo_remoto": MODO_REMOTO,
        "perfis_protegidos": len(PERFIS_BLOQUEADOS),
    }


@app.get("/api/config")
def get_config() -> dict[str, Any]:
    perfil_sugerido = (
        APP_PERFIL_CONVIDADO if "padrao" in PERFIS_BLOQUEADOS else "padrao"
    )
    return {
        "modo_remoto": MODO_REMOTO,
        "perfis_bloqueados": sorted(PERFIS_BLOQUEADOS),
        "perfil_padrao_sugerido": perfil_sugerido,
        "perfil_convidado": APP_PERFIL_CONVIDADO,
        "acesso_por_codigo": bool(APP_ACCESS_CODE),
        "limite_ia_por_min": IA_RATE_LIMIT_POR_MIN,
    }


# ---------------------------------------------------------------------------
# Rotas de negócio: Setpoints, Histórico, Exames e Alimentos/Rótulos
# ---------------------------------------------------------------------------

@app.get("/api/setpoints")
def get_setpoints(
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    return get_setpoints_row(perfil)


@app.put("/api/setpoints")
def update_setpoints(
    payload: SetpointsUpdate,
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    if payload.potassio_alerta >= payload.potassio_critico:
        raise HTTPException(
            status_code=400,
            detail="O alerta de potássio deve ser menor que o valor crítico de potássio.",
        )
    if payload.sodio_min >= payload.sodio_max:
        raise HTTPException(
            status_code=400,
            detail="O limite mínimo de sódio deve ser menor que o limite máximo de sódio.",
        )

    now = utc_now_iso()
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO setpoints (
                perfil_id, potassio_alerta, potassio_critico, fosforo_alerta,
                sodio_min, sodio_max, calcio_min,
                sodio_rotulo_solido_100g, sodio_rotulo_liquido_100ml, atualizado_em
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(perfil_id) DO UPDATE SET
                potassio_alerta=excluded.potassio_alerta,
                potassio_critico=excluded.potassio_critico,
                fosforo_alerta=excluded.fosforo_alerta,
                sodio_min=excluded.sodio_min,
                sodio_max=excluded.sodio_max,
                calcio_min=excluded.calcio_min,
                sodio_rotulo_solido_100g=excluded.sodio_rotulo_solido_100g,
                sodio_rotulo_liquido_100ml=excluded.sodio_rotulo_liquido_100ml,
                atualizado_em=excluded.atualizado_em
            """,
            (
                perfil,
                payload.potassio_alerta,
                payload.potassio_critico,
                payload.fosforo_alerta,
                payload.sodio_min,
                payload.sodio_max,
                payload.calcio_min,
                payload.sodio_rotulo_solido_100g,
                payload.sodio_rotulo_liquido_100ml,
                now,
            ),
        )
        conn.commit()
    return get_setpoints_row(perfil)


@app.post("/api/analisar-exame")
async def analisar_exame(
    request: Request,
    arquivo: UploadFile = File(...),
    incluir_sorologias: bool = Form(default=False),
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    verificar_rate_limit(request, perfil)
    file_bytes, mime = await ler_upload_validado(arquivo)

    instrucao_sorologia = (
        "Pode incluir Anti-HBs, HBsAg, Anti-HCV e Anti-HIV se aparecerem no laudo."
        if incluir_sorologias
        else "NÃO extraia sorologias (Anti-HBs, HBsAg, Anti-HCV, Anti-HIV)."
    )

    prompt = (
        "Você é um extrator rigoroso de laudos laboratoriais brasileiros (incluindo "
        "laudos em PDF e históricos consolidados de hemodiálise). "
        "REGRAS OBRIGATÓRIAS:\n"
        "1. PRIVACIDADE: NÃO inclua nome do paciente, CPF, data de nascimento, número "
        "de atendimento, nome do médico ou clínica em nenhum campo.\n"
        f"2. SOROLOGIAS: {instrucao_sorologia}\n"
        "3. DATA CORRETA: Priorize SEMPRE 'Data Coleta' (geralmente na parte inferior "
        "ou ao lado do exame) em vez da data do pedido/cadastro no cabeçalho.\n"
        "4. EXAMES PARECIDOS: Separe exatamente 'UREIA pré hemodiálise' de "
        "'UREIA pós hemodiálise', e 'Cálcio' de 'Cálcio Corrigido'. Preserve o nome "
        "bruto exatamente como aparece no laudo.\n"
        "5. HISTÓRICOS LONGOS: Se o arquivo tiver várias páginas com múltiplas datas, "
        "extraia os exames renais e de acompanhamento principais (Potássio, Fósforo, "
        "Cálcio, Cálcio Corrigido, Sódio, Albumina, Creatinina, Ureia pré/pós-HD, Kt/V, "
        "URR, PNA, Hemoglobina, Hematócrito, Plaquetas, Leucócitos, Ferritina, PTH, "
        "Vitamina D, Magnésio, Bicarbonato, TGP, TGO, Tempo de Protrombina e Peso Seco Bia). "
        "Em Tempo de Protrombina, se o campo 'resultado' for 0,00 mas houver 'XX,XX SEGUNDOS' "
        "logo abaixo, extraia o texto em segundos.\n"
        "6. VALORES BRUTOS: Copie o número exatamente como impresso (ex.: '6,4', "
        "'0000056,70', '169000'). Não invente valores ausentes nem referências truncadas."
    )

    extraido = chamar_gemini_json(file_bytes, mime, prompt, SCHEMA_EXAME)
    itens = extraido.get("exames") or []

    inseridos = 0
    atualizados = 0
    duplicados_ignorados = 0
    alertas_qualidade: list[str] = []
    salvos: list[dict[str, Any]] = []
    now = utc_now_iso()

    with get_conn() as conn:
        for item in itens:
            data_iso = normalizar_data(str(item.get("data_coleta", "")))
            nome_bruto = str(item.get("nome_bruto", "")).strip()
            valor_bruto = str(item.get("valor_bruto", "")).strip()
            unidade_raw = str(item.get("unidade", "") or "").strip()
            ref_bruta = str(item.get("ref_bruta", "") or "").strip()

            if not data_iso or not nome_bruto or not valor_bruto:
                continue

            codigo, nome_exibicao, unidade_padrao = classificar_exame(nome_bruto)
            if codigo in SOROLOGIAS_CODIGOS and not incluir_sorologias:
                continue

            unidade = unidade_raw or unidade_padrao
            valor_num = converter_numero_br(valor_bruto)
            obs_partes: list[str] = []

            if valor_num is not None and valor_num == 0.0 and codigo in ZERO_IMPOSSIVEL:
                alertas_qualidade.append(
                    f"Ignorado valor zerado suspeito: {nome_exibicao} em {data_iso} ('{valor_bruto}')."
                )
                continue

            if valor_num is not None:
                valor_num, unidade, obs_escala = normalizar_escala(codigo, valor_num, unidade)
                if obs_escala:
                    obs_partes.append(obs_escala)
                    alertas_qualidade.append(f"{nome_exibicao} ({data_iso}): {obs_escala}.")

            ref_min, ref_max, ref_limpa = parse_referencia(ref_bruta)
            if "truncada" in ref_limpa.lower() or "ilegível" in ref_limpa.lower():
                obs_partes.append(ref_limpa)
            observacao = "; ".join(obs_partes)

            existente = conn.execute(
                """
                SELECT id, valor_num, valor_texto
                FROM exames
                WHERE perfil_id = ? AND data_coleta = ? AND codigo_exame = ?
                """,
                (perfil, data_iso, codigo),
            ).fetchone()

            if existente:
                mesmo_num = (
                    existente["valor_num"] is not None
                    and valor_num is not None
                    and abs(existente["valor_num"] - valor_num) < 1e-6
                )
                mesmo_txt = (existente["valor_texto"] or "") == valor_bruto
                if mesmo_num or (valor_num is None and mesmo_txt):
                    duplicados_ignorados += 1
                    continue
                conn.execute(
                    """
                    UPDATE exames
                    SET valor_num = ?, valor_texto = ?, unidade = ?,
                        ref_min = ?, ref_max = ?, ref_texto = ?,
                        observacao = ?, criado_em = ?
                    WHERE id = ?
                    """,
                    (
                        valor_num,
                        valor_bruto,
                        unidade,
                        ref_min,
                        ref_max,
                        ref_limpa,
                        observacao,
                        now,
                        existente["id"],
                    ),
                )
                atualizados += 1
            else:
                conn.execute(
                    """
                    INSERT INTO exames (
                        perfil_id, data_coleta, codigo_exame, nome_exibicao,
                        valor_num, valor_texto, unidade, ref_min, ref_max,
                        ref_texto, observacao, criado_em
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        perfil,
                        data_iso,
                        codigo,
                        nome_exibicao,
                        valor_num,
                        valor_bruto,
                        unidade,
                        ref_min,
                        ref_max,
                        ref_limpa,
                        observacao,
                        now,
                    ),
                )
                inseridos += 1

            salvos.append(
                {
                    "data_coleta": data_iso,
                    "codigo_exame": codigo,
                    "nome_exibicao": nome_exibicao,
                    "valor_num": valor_num,
                    "valor_texto": valor_bruto,
                    "unidade": unidade,
                    "ref_texto": ref_limpa,
                    "observacao": observacao,
                }
            )
        conn.commit()

    sp = get_setpoints_row(perfil)
    alertas_clinicos = []
    for ex in salvos:
        if ex["codigo_exame"] == "potassio" and ex["valor_num"] is not None:
            if ex["valor_num"] >= sp["potassio_critico"]:
                alertas_clinicos.append(
                    f"Potássio de {ex['valor_num']:.1f} mEq/L em {ex['data_coleta']} está na faixa grave (≥ {sp['potassio_critico']:.1f}). "
                    "Se houver palpitações, fraqueza intensa, falta de ar, dor no peito ou desmaio, procure UPA/pronto-socorro ou ligue SAMU 192 imediatamente."
                )
            elif ex["valor_num"] >= sp["potassio_alerta"]:
                alertas_clinicos.append(
                    f"Potássio de {ex['valor_num']:.1f} mEq/L em {ex['data_coleta']} acima do alerta configurado ({sp['potassio_alerta']:.1f}). Leve esse resultado à equipe renal."
                )

    return {
        "tipo_documento": extraido.get("tipo_documento", ""),
        "data_pedido_ignorada": extraido.get("data_pedido_ignorada", ""),
        "observacoes_leitura": extraido.get("observacoes_leitura", ""),
        "inseridos": inseridos,
        "atualizados": atualizados,
        "duplicados_ignorados": duplicados_ignorados,
        "alertas_qualidade": alertas_qualidade,
        "alertas_clinicos": alertas_clinicos,
        "exames_processados": salvos,
    }


@app.get("/api/historico")
def get_historico(
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    ctx = obter_contexto_exames(perfil)

    return {
        "perfil_id": perfil,
        "setpoints": ctx["setpoints"],
        "total_registros": ctx["total_registros"],
        "ultimos": list(ctx["ultimos_map"].values()),
        "produtos_ca_p": ctx["produtos_ca_p"],
        "registros": ctx["registros"],
    }


@app.delete("/api/exames/{exame_id}")
def delete_exame(
    exame_id: int,
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM exames WHERE id = ? AND perfil_id = ?",
            (exame_id, perfil),
        )
        conn.commit()
    if cur.rowcount == 0:
        raise HTTPException(status_code=404, detail="Registro não encontrado neste perfil.")
    return {"ok": True, "id_removido": exame_id}


@app.delete("/api/historico/limpar")
def limpar_historico(
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM exames WHERE perfil_id = ?", (perfil,))
        conn.commit()
    return {"ok": True, "removidos": cur.rowcount}


@app.get("/api/historico-alimentos")
def get_historico_alimentos(
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT * FROM historico_alimentos
            WHERE perfil_id = ?
            ORDER BY id DESC
            LIMIT 50
            """,
            (perfil,),
        ).fetchall()
    return {"perfil_id": perfil, "registros": [dict(r) for r in rows]}


@app.delete("/api/historico-alimentos/limpar")
def limpar_historico_alimentos(
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM historico_alimentos WHERE perfil_id = ?", (perfil,)
        )
        conn.commit()
    return {"ok": True, "removidos": cur.rowcount}


@app.post("/api/analisar-rotulo")
async def analisar_rotulo(
    request: Request,
    arquivo: UploadFile = File(...),
    x_perfil_id: Optional[str] = Header(default="padrao"),
    x_access_code: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    perfil = resolver_perfil_permitido(x_perfil_id, x_access_code)
    verificar_rate_limit(request, perfil)
    file_bytes, mime = await ler_upload_validado(arquivo)

    ctx = obter_contexto_exames(perfil)
    sp = ctx["setpoints"]
    ultimos = ctx["ultimos_map"]
    ca_p = ctx["ca_p_recente"]

    prompt = (
        "Você é um assistente educativo de leitura alimentar para pessoas em acompanhamento renal "
        "(incluindo idosos). Analise a imagem ou PDF enviado: pode ser um RÓTULO/TABELA NUTRICIONAL "
        "brasileira OU uma FOTO DE ALIMENTO/PRATO SEM RÓTULO (fruta, carne, lanche, queijo, bebida etc.).\n\n"
        "Últimos exames numéricos salvos neste perfil (sem identificação pessoal):\n"
        f"{ctx['resumo_texto']}\n\n"
        "Regras obrigatórias:\n"
        "1. Não dê diagnóstico nem prescrição médica; use linguagem simples, calma e direta em português do Brasil.\n"
        "2. Se for rótulo: use origem_leitura='rotulo', extraia produto, alimento_identificado, tipo_alimento "
        "('solido' ou 'liquido'), porcao_texto, sódio (por 100 g/ml e por porção), potássio e fósforo "
        "(use -1 quando não estiverem na tabela) e transcreva fielmente os ingredientes. "
        "Atenção especial a aditivos de fósforo (fosfatos, ácido fosfórico, polifosfatos, INS 338-343, INS 450-452) "
        "e de potássio (cloreto/sorbato/citrato/fosfato/acesulfame/sulfito de potássio, sal light/diet, "
        "INS 202, 224, 225, 332, 340, 508, 950).\n"
        "3. Se for alimento sem rótulo: use origem_leitura='alimento_sem_rotulo', ingredientes_texto="
        "'Alimento sem rótulo visível', use -1 para valores nutricionais não informados na foto, "
        "identifique o alimento visível e avalie o risco de potássio, fósforo e sódio considerando os exames acima "
        "(por exemplo, se potássio estiver acima do alerta/crítico, alerte claramente sobre alimentos ricos em "
        "potássio como banana, laranja, abacate, água de coco, batata sem remolho e embutidos). "
        "Se não der para identificar com segurança o ingrediente ou preparo, use veredito_pessoal='VERIFICAR'.\n"
        "4. No campo texto_voz escreva uma frase fluida pronta para leitura em voz alta para idosos, "
        "sem siglas nem abreviações técnicas (diga 'miligramas', 'por cem gramas', etc.)."
    )

    extraido = chamar_gemini_json(file_bytes, mime, prompt, SCHEMA_ROTULO)

    def lim(val: Any) -> Optional[float]:
        if val is None:
            return None
        try:
            f = float(val)
            return f if f >= 0 else None
        except (TypeError, ValueError):
            return None

    sodio_100 = lim(extraido.get("sodio_mg_por_100"))
    sodio_porcao = lim(extraido.get("sodio_mg_porcao"))
    potassio_100 = lim(extraido.get("potassio_mg_por_100"))
    fosforo_100 = lim(extraido.get("fosforo_mg_por_100"))
    ingredientes = str(extraido.get("ingredientes_texto", "") or "").strip()

    origem_raw = sem_acento(str(extraido.get("origem_leitura", "rotulo")))
    origem_leitura = "alimento_sem_rotulo" if "sem" in origem_raw else "rotulo"

    tipo_raw = sem_acento(str(extraido.get("tipo_alimento", "solido")))
    eh_liquido = "liq" in tipo_raw
    limite_sodio = (
        sp["sodio_rotulo_liquido_100ml"] if eh_liquido else sp["sodio_rotulo_solido_100g"]
    )
    unid_100 = "100 ml" if eh_liquido else "100 g"

    hits_fosf, hits_pot = analisar_ingredientes_local(ingredientes)

    # Guardrail determinístico: só pode elevar a severidade, nunca reduzir
    ordem = {"MAIS_SEGURO": 0, "VERIFICAR": 1, "MODERAR": 2, "EVITAR": 3}
    vp_raw = str(extraido.get("veredito_pessoal", "") or "").strip().upper()
    veredito = vp_raw if vp_raw in ordem else "VERIFICAR"

    def elevar(novo: str) -> None:
        nonlocal veredito
        if ordem[novo] > ordem[veredito]:
            veredito = novo

    def add_motivo(texto: str) -> None:
        if texto and texto not in motivos:
            motivos.append(texto)

    motivos: list[str] = [
        str(m).strip() for m in (extraido.get("motivos") or []) if str(m).strip()
    ]

    k_ex = ultimos.get("potassio")
    p_ex = ultimos.get("fosforo")
    na_ex = ultimos.get("sodio")

    k_alto = bool(k_ex and k_ex["valor_num"] is not None and k_ex["valor_num"] >= sp["potassio_alerta"])
    k_critico = bool(k_ex and k_ex["valor_num"] is not None and k_ex["valor_num"] >= sp["potassio_critico"])
    p_alto = bool(
        (p_ex and p_ex["valor_num"] is not None and p_ex["valor_num"] > sp["fosforo_alerta"])
        or (ca_p is not None and ca_p >= 55.0)
    )

    if hits_fosf:
        elevar("EVITAR" if p_alto else "MODERAR")
        add_motivo(f"Aditivos fosfatados encontrados nos ingredientes: {', '.join(hits_fosf)}.")
    if hits_pot:
        elevar("EVITAR" if (k_alto or k_critico) else "MODERAR")
        add_motivo(f"Aditivos/substitutos com potássio encontrados: {', '.join(hits_pot)}.")

    if sodio_100 is not None and sodio_100 >= limite_sodio:
        elevar("EVITAR")
        add_motivo(
            f"Sódio alto ({sodio_100:.0f} mg/{unid_100}, limite configurado: ≥ {limite_sodio:.0f} mg/{unid_100})."
        )
    elif sodio_100 is not None and sodio_100 >= limite_sodio * 0.5:
        elevar("MODERAR")
        add_motivo(f"Sódio moderado ({sodio_100:.0f} mg/{unid_100}).")

    if potassio_100 is not None and potassio_100 > 0 and (k_alto or k_critico):
        elevar("EVITAR" if k_critico else "MODERAR")
        add_motivo(
            f"Declara {potassio_100:.0f} mg de potássio/{unid_100} e o último exame de potássio está em {k_ex['valor_num']:.1f} mEq/L."
        )
    if fosforo_100 is not None and fosforo_100 > 0 and p_alto:
        elevar("MODERAR")
        add_motivo(f"Declara {fosforo_100:.0f} mg de fósforo/{unid_100} com fósforo/Ca × P em alerta.")

    if origem_leitura == "rotulo":
        if potassio_100 is None:
            if k_alto or k_critico:
                elevar("VERIFICAR")
            add_motivo(
                "Potássio não declarado na tabela (no Brasil, a declaração é obrigatória apenas em sal hipossódico)."
            )
        if fosforo_100 is None and not hits_fosf:
            if p_alto:
                elevar("VERIFICAR")
            add_motivo("Fósforo não declarado na tabela nutricional.")

    if na_ex and na_ex["valor_num"] is not None:
        if na_ex["valor_num"] > sp["sodio_max"] or na_ex["valor_num"] < sp["sodio_min"]:
            add_motivo(
                f"Último exame de sódio ({na_ex['data_coleta']}): {na_ex['valor_num']:.0f} mEq/L "
                f"(faixa configurada: {sp['sodio_min']:.0f} a {sp['sodio_max']:.0f})."
            )

    if veredito == "EVITAR":
        classificacao = "VERMELHO"
    elif veredito in ("MODERAR", "VERIFICAR"):
        classificacao = "AMARELO"
    else:
        classificacao = "VERDE"

    titulos_padrao = {
        "EVITAR": "Melhor evitar agora",
        "MODERAR": "Atenção: consumir com moderação",
        "VERIFICAR": "Confira antes de consumir",
        "MAIS_SEGURO": "Opção mais segura pelo que foi lido",
    }
    produto = str(extraido.get("produto") or "Produto").strip()
    alimento_ident = str(extraido.get("alimento_identificado") or produto).strip()
    veredito_titulo = str(extraido.get("veredito_titulo") or titulos_padrao[veredito]).strip()
    explicacao_simples = str(extraido.get("explicacao_simples") or "").strip()
    alternativa_sugerida = str(extraido.get("alternativa_sugerida") or "").strip()
    resumo_educativo = str(extraido.get("resumo_educativo") or "").strip()
    texto_voz = str(extraido.get("texto_voz") or "").strip()
    if not texto_voz:
        texto_voz = f"{alimento_ident}. {veredito_titulo}. {explicacao_simples or resumo_educativo}".strip()

    try:
        with get_conn() as conn:
            conn.execute(
                """
                INSERT INTO historico_alimentos (
                    perfil_id, produto, origem_leitura, tipo_alimento,
                    classificacao, veredito_pessoal, sodio_mg_por_100,
                    potassio_mg_por_100, fosforo_mg_por_100,
                    aditivos_fosfato, aditivos_potassio, usou_exames, criado_em
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    perfil,
                    alimento_ident,
                    origem_leitura,
                    "líquido" if eh_liquido else "sólido",
                    classificacao,
                    veredito,
                    sodio_100,
                    potassio_100,
                    fosforo_100,
                    ", ".join(hits_fosf),
                    ", ".join(hits_pot),
                    1 if ctx["total_registros"] > 0 else 0,
                    utc_now_iso(),
                ),
            )
            conn.commit()
    except sqlite3.Error:
        pass

    return {
        "produto": produto,
        "alimento_identificado": alimento_ident,
        "origem_leitura": origem_leitura,
        "tipo_alimento": "líquido" if eh_liquido else "sólido",
        "porcao_texto": str(extraido.get("porcao_texto") or ""),
        "sodio_mg_por_100": sodio_100,
        "sodio_mg_porcao": sodio_porcao,
        "potassio_mg_por_100": potassio_100,
        "fosforo_mg_por_100": fosforo_100,
        "ingredientes_texto": ingredientes or "Alimento sem rótulo visível",
        "aditivos_fosfato": hits_fosf,
        "aditivos_potassio": hits_pot,
        "classificacao": classificacao,
        "veredito_pessoal": veredito,
        "veredito_titulo": veredito_titulo,
        "motivos": motivos,
        "explicacao_simples": explicacao_simples,
        "alternativa_sugerida": alternativa_sugerida,
        "texto_voz": texto_voz,
        "resumo_educativo": resumo_educativo,
        "usou_exames_perfil": ctx["total_registros"] > 0,
    }