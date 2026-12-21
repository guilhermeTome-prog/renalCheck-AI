"use strict";

// --- Referências de elementos ---
const perfilSelect = document.getElementById("perfilSelect");
const inputRotuloCamera = document.getElementById("inputRotuloCamera");
const inputRotuloGaleria = document.getElementById("inputRotuloGaleria");
const btnAbrirUploadExame = document.getElementById("btnAbrirUploadExame");
const btnFecharUploadExame = document.getElementById("btnFecharUploadExame");
const uploadExameCard = document.getElementById("uploadExameCard");
const btnExame = document.getElementById("btnExame");
const inputExame = document.getElementById("inputExame");
const chkAnonimizado = document.getElementById("chkAnonimizado");
const chkIncluirSorologias = document.getElementById("chkIncluirSorologias");

const statusCard = document.getElementById("statusCard");
const resultadoCard = document.getElementById("resultadoCard");
const homeExamBanner = document.getElementById("homeExamBanner");
const examesConteudo = document.getElementById("examesConteudo");
const metasContainer = document.getElementById("metasContainer");
const gerenciarContainer = document.getElementById("gerenciarContainer");

const navBtns = [...document.querySelectorAll(".nav-btn")];
const navExamesBadge = document.getElementById("navExamesBadge");
const tabPanels = {
  inicio: document.getElementById("tabInicio"),
  exames: document.getElementById("tabExames"),
  ajustes: document.getElementById("tabAjustes"),
};

const btnFonteMenor = document.getElementById("btnFonteMenor");
const btnFonteMaior = document.getElementById("btnFonteMaior");
const scaleBtns = [...document.querySelectorAll("[data-scale]")];
const rateBtns = [...document.querySelectorAll("[data-rate]")];
const vozSelect = document.getElementById("vozSelect");
const chkAutoFala = document.getElementById("chkAutoFala");
const btnTestarVoz = document.getElementById("btnTestarVoz");

// --- Estado global ---
const ESCALAS = [1, 1.12, 1.28];
const SETPOINTS_PADRAO = {
  potassio_alerta: 5.5,
  potassio_critico: 6.5,
  fosforo_alerta: 5.0,
  sodio_min: 132,
  sodio_max: 143,
  calcio_min: 8.3,
  sodio_rotulo_solido_100g: 600,
  sodio_rotulo_liquido_100ml: 300,
};

let historicoCache = null;
let textoVozAtual = "";
let botaoVozAtivo = null;
let fotoPreviewUrl = null;
let vozesDisponiveis = [];
let falandoAgora = false;

// --- Escapa HTML sem entidades literais (seguro contra conversão em editores/chats) ---
function escapeHtml(txt) {
  const amp = "&";
  return String(txt ?? "")
    .replaceAll(amp, amp + "amp;")
    .replaceAll("<", amp + "lt;")
    .replaceAll(">", amp + "gt;")
    .replaceAll('"', amp + "quot;")
    .replaceAll("'", amp + "#39;");
}

function normalizarTexto(txt) {
  return String(txt ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

// Corrige pequenos erros comuns de leitura no rótulo de exibição (sem alterar o banco)
function limparNomeExame(nome) {
  const bruto = String(nome ?? "").trim().replace(/\.+$/, "");
  const norm = normalizarTexto(bruto);
  if (norm === "bastoinetes") return "Bastonetes";
  if (norm === "ureia pos-hd" || norm === "ureia pos hd") return "Ureia pós-HD";
  return bruto || "Exame";
}

function getHeaders() {
  return { "X-Perfil-Id": perfilSelect.value || "padrao" };
}

function formatarDataBr(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return escapeHtml(iso || "—");
  const [a, m, d] = iso.split("-");
  return `${d}/${m}/${a}`;
}

function formatarDataVoz(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  const [a, m, d] = iso.split("-");
  const meses = [
    "janeiro", "fevereiro", "março", "abril", "maio", "junho",
    "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
  ];
  const mesNome = meses[Number(m) - 1] || m;
  return `${Number(d)} de ${mesNome} de ${a}`;
}

function formatarNumBr(val, casas = 2) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  return Number(val).toLocaleString("pt-BR", { maximumFractionDigits: casas });
}

function formatarValor(ex) {
  if (ex.valor_num !== null && ex.valor_num !== undefined) {
    return `${Number(ex.valor_num).toLocaleString("pt-BR")} ${ex.unidade || ""}`.trim();
  }
  return `${ex.valor_texto || "—"} ${ex.unidade || ""}`.trim();
}

function mostrarStatus(msg, tipo = "info", carregando = false) {
  statusCard.classList.remove("hidden");
  let cls = "alerta-info";
  if (tipo === "erro") cls = "alerta-critico";
  else if (tipo === "ok") cls = "alerta-ok";
  else if (tipo === "aviso") cls = "alerta-aviso";

  if (carregando) {
    statusCard.innerHTML = `<div class="alerta-box ${cls} spinner-row"><span class="spinner" aria-hidden="true"></span><span>${escapeHtml(msg)}</span></div>`;
  } else {
    statusCard.innerHTML = `<div class="alerta-box ${cls}">${escapeHtml(msg)}</div>`;
  }
}

function ocultarStatus() {
  statusCard.classList.add("hidden");
  statusCard.innerHTML = "";
}

// Lê JSON com segurança para evitar erro genérico quando o servidor devolve HTML/texto
async function lerJsonSeguro(resp, fallbackMsg) {
  const texto = await resp.text();
  let dados = null;
  if (texto) {
    try {
      dados = JSON.parse(texto);
    } catch (_) {
      dados = null;
    }
  }
  if (!resp.ok) {
    const detalhe =
      dados && typeof dados === "object" && dados.detail
        ? (typeof dados.detail === "string" ? dados.detail : JSON.stringify(dados.detail))
        : null;
    throw new Error(detalhe || `${fallbackMsg} (HTTP ${resp.status})`);
  }
  if (dados === null) {
    throw new Error(`${fallbackMsg} (resposta inválida do servidor, HTTP ${resp.status})`);
  }
  return dados;
}

// --- Controle de tamanho da letra (salvo no aparelho) ---
function aplicarEscala(escala) {
  const num = ESCALAS.includes(Number(escala)) ? Number(escala) : 1.12;
  document.documentElement.style.setProperty("--fs-scale", String(num));
  localStorage.setItem("renalcheck_fonte", String(num));
  scaleBtns.forEach((b) => {
    b.setAttribute("aria-pressed", Number(b.dataset.scale) === num ? "true" : "false");
  });
  btnFonteMenor.disabled = num <= ESCALAS[0];
  btnFonteMaior.disabled = num >= ESCALAS[ESCALAS.length - 1];
}

btnFonteMenor.addEventListener("click", () => {
  const atual = Number(localStorage.getItem("renalcheck_fonte") || 1.12);
  const idx = Math.max(0, ESCALAS.indexOf(atual) - 1);
  aplicarEscala(ESCALAS[idx]);
});

btnFonteMaior.addEventListener("click", () => {
  const atual = Number(localStorage.getItem("renalcheck_fonte") || 1.12);
  const pos = ESCALAS.indexOf(atual);
  const idx = pos === -1 ? 2 : Math.min(ESCALAS.length - 1, pos + 1);
  aplicarEscala(ESCALAS[idx]);
});

scaleBtns.forEach((b) => {
  b.addEventListener("click", () => aplicarEscala(Number(b.dataset.scale)));
});

aplicarEscala(Number(localStorage.getItem("renalcheck_fonte") || 1.12));

// --- Leitura em voz alta (otimizada para iPhone Safari / pt-BR) ---
function prepararTextoParaVoz(texto) {
  return String(texto ?? "")
    .replace(/[<>]/g, " ")
    .replace(/[*_`#]/g, "")
    .replace(/mEq\/L/gi, "miliequivalentes por litro")
    .replace(/mg\/dL/gi, "miligramas por decilitro")
    .replace(/g\/dL/gi, "gramas por decilitro")
    .replace(/\/mm³/g, "por milímetro cúbico")
    .replace(/\/mm3/gi, "por milímetro cúbico")
    .replace(/U\/L/g, "unidades por litro")
    .replace(/Ca\s*[×xX]\s*P/g, "cálcio vezes fósforo")
    .replace(/pós-HD/gi, "pós hemodiálise")
    .replace(/100\s*ml/gi, "100 mililitros")
    .replace(/100\s*g\b/gi, "100 gramas")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function carregarVozes() {
  if (!("speechSynthesis" in window)) {
    vozSelect.innerHTML = `<option value="">Voz indisponível neste navegador</option>`;
    return;
  }
  const todas = window.speechSynthesis.getVoices() || [];
  const pt = todas.filter((v) => /^pt/i.test(v.lang || ""));
  vozesDisponiveis = pt.length > 0 ? pt : todas;

  const salva = localStorage.getItem("renalcheck_voz") || "";
  const opcoes = [`<option value="">Automática (Português do Brasil)</option>`].concat(
    vozesDisponiveis.map((v) => {
      const sel = v.voiceURI === salva ? " selected" : "";
      const rotulo = `${v.name} (${v.lang})`;
      return `<option value="${escapeHtml(v.voiceURI)}"${sel}>${escapeHtml(rotulo)}</option>`;
    })
  );
  vozSelect.innerHTML = opcoes.join("");
}

function escolherVozPtBr() {
  const escolhida = localStorage.getItem("renalcheck_voz") || "";
  const todas = "speechSynthesis" in window ? window.speechSynthesis.getVoices() || [] : [];
  if (escolhida) {
    const achada = todas.find((v) => v.voiceURI === escolhida);
    if (achada) return achada;
  }
  return (
    todas.find((v) => /^pt[-_]BR$/i.test(v.lang || "") && /luciana|fernanda|felipe|maria|google|apple/i.test(v.name || "")) ||
    todas.find((v) => /^pt[-_]BR$/i.test(v.lang || "")) ||
    todas.find((v) => /^pt/i.test(v.lang || "")) ||
    null
  );
}

function atualizarBotaoVoz(btn, ativo) {
  if (!btn) return;
  const labelParado = btn.dataset.labelPlay || "🔊 Ouvir Resposta";
  btn.classList.toggle("speaking", ativo);
  btn.setAttribute("aria-pressed", ativo ? "true" : "false");
  btn.textContent = ativo ? "⏹ Parar Leitura" : labelParado;
}

function pararFala() {
  falandoAgora = false;
  if ("speechSynthesis" in window) {
    try { window.speechSynthesis.cancel(); } catch (_) { }
  }
  if (botaoVozAtivo) {
    atualizarBotaoVoz(botaoVozAtivo, false);
    botaoVozAtivo = null;
  }
}

function falarTexto(texto, btnOrigem = null) {
  if (!("speechSynthesis" in window)) {
    mostrarStatus("Este navegador não oferece leitura em voz alta.", "aviso");
    return;
  }
  const jaTocandoMesmoBotao = falandoAgora && btnOrigem && botaoVozAtivo === btnOrigem;
  pararFala();
  if (jaTocandoMesmoBotao) return;

  const limpo = prepararTextoParaVoz(texto);
  if (!limpo) return;

  const utter = new SpeechSynthesisUtterance(limpo);
  const voz = escolherVozPtBr();
  if (voz) utter.voice = voz;
  utter.lang = voz?.lang || "pt-BR";
  utter.rate = Number(localStorage.getItem("renalcheck_rate") || 1.3);
  utter.pitch = 1.0;

  falandoAgora = true;
  botaoVozAtivo = btnOrigem;
  if (btnOrigem) atualizarBotaoVoz(btnOrigem, true);

  utter.onend = () => {
    falandoAgora = false;
    if (botaoVozAtivo) {
      atualizarBotaoVoz(botaoVozAtivo, false);
      botaoVozAtivo = null;
    }
  };
  utter.onerror = () => {
    falandoAgora = false;
    if (botaoVozAtivo) {
      atualizarBotaoVoz(botaoVozAtivo, false);
      botaoVozAtivo = null;
    }
  };

  try {
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  } catch (_) {
    falandoAgora = false;
    if (btnOrigem) atualizarBotaoVoz(btnOrigem, false);
  }
}

// Configura controles de voz
function aplicarRate(rate) {
  const val = Number(rate) || 1.3;
  localStorage.setItem("renalcheck_rate", String(val));
  rateBtns.forEach((b) => {
    b.setAttribute("aria-pressed", Number(b.dataset.rate) === val ? "true" : "false");
  });
}

rateBtns.forEach((b) => b.addEventListener("click", () => aplicarRate(Number(b.dataset.rate))));
aplicarRate(Number(localStorage.getItem("renalcheck_rate") || 1.3));

vozSelect.addEventListener("change", () => {
  localStorage.setItem("renalcheck_voz", vozSelect.value);
});

chkAutoFala.checked = localStorage.getItem("renalcheck_autofala") === "true";
chkAutoFala.addEventListener("change", () => {
  localStorage.setItem("renalcheck_autofala", chkAutoFala.checked ? "true" : "false");
});

btnTestarVoz.dataset.labelPlay = "🔊 Testar Voz";
btnTestarVoz.addEventListener("click", () => {
  falarTexto("Olá! A leitura em voz alta do RenalCheck está funcionando bem. Quando tirar foto de um alimento, toque no botão ouvir resposta.", btnTestarVoz);
});

if ("speechSynthesis" in window) {
  carregarVozes();
  if (typeof window.speechSynthesis.addEventListener === "function") {
    window.speechSynthesis.addEventListener("voiceschanged", carregarVozes);
  } else {
    window.speechSynthesis.onvoiceschanged = carregarVozes;
  }
}

// --- Navegação por abas ---
function abrirAba(nome) {
  pararFala();
  Object.entries(tabPanels).forEach(([chave, el]) => {
    el.classList.toggle("hidden", chave !== nome);
  });
  navBtns.forEach((b) => {
    if (b.dataset.tab === nome) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  ocultarStatus();
  if (nome === "exames") {
    renderAbaExames(historicoCache);
    carregarHistorico(true);
  } else if (nome === "ajustes" && !historicoCache) {
    carregarHistorico(true);
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

navBtns.forEach((b) => b.addEventListener("click", () => abrirAba(b.dataset.tab)));

// --- Perfil e Usuários (login local simples por nome ou e-mail) ---
const topbarSub = document.getElementById("topbarSub");
const usuarioAtivoTexto = document.getElementById("usuarioAtivoTexto");
const seletorPerfilWrap = document.getElementById("seletorPerfilWrap");
const inputNovoUsuario = document.getElementById("inputNovoUsuario");
const btnEntrarUsuario = document.getElementById("btnEntrarUsuario");
const btnRemoverUsuario = document.getElementById("btnRemoverUsuario");
const loginOverlay = document.getElementById("loginOverlay");
const inputLoginInicial = document.getElementById("inputLoginInicial");
const btnLoginInicial = document.getElementById("btnLoginInicial");
const loginErro = document.getElementById("loginErro");

let perfisBloqueadosSet = new Set();

function gerarIdUsuario(raw) {
  const norm = normalizarTexto(raw)
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return norm.slice(0, 40) || "usuario";
}

function carregarListaPerfis() {
  try {
    const raw = localStorage.getItem("renalcheck_usuarios");
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr)
      ? arr.filter((u) => u && u.id && u.nome && !perfisBloqueadosSet.has(u.id))
      : [];
  } catch (_) {
    return [];
  }
}

function salvarListaPerfis(lista) {
  localStorage.setItem("renalcheck_usuarios", JSON.stringify(lista));
}

function obterNomePerfilAtivo() {
  const id = perfilSelect.value || "";
  const achado = carregarListaPerfis().find((u) => u.id === id);
  return achado ? achado.nome : (id || "Sem usuário");
}

function mostrarErroLogin(msg) {
  if (loginErro) {
    loginErro.textContent = msg;
    loginErro.classList.toggle("hidden", !msg);
  }
  if (msg) mostrarStatus(msg, "erro");
}

function atualizarInterfacePerfis() {
  const lista = carregarListaPerfis();
  const atual = localStorage.getItem("renalcheck_perfil") || "";
  perfilSelect.innerHTML = "";
  lista.forEach((u) => {
    const opt = document.createElement("option");
    opt.value = u.id;
    opt.textContent = u.nome;
    perfilSelect.appendChild(opt);
  });

  const ativo = lista.find((u) => u.id === atual) || lista[0] || null;
  if (ativo) {
    perfilSelect.value = ativo.id;
    localStorage.setItem("renalcheck_perfil", ativo.id);
    if (usuarioAtivoTexto) usuarioAtivoTexto.textContent = ativo.nome;
    if (topbarSub) topbarSub.textContent = `Olá, ${ativo.nome} · Posso comer?`;
    if (loginOverlay) loginOverlay.classList.add("hidden");
    mostrarErroLogin("");
  } else {
    perfilSelect.value = "";
    if (usuarioAtivoTexto) usuarioAtivoTexto.textContent = "Nenhum usuário cadastrado";
    if (topbarSub) topbarSub.textContent = "Posso comer? · Com leitura por voz";
    if (loginOverlay) loginOverlay.classList.remove("hidden");
  }

  // O seletor só aparece quando há mais de 1 usuário cadastrado
  if (seletorPerfilWrap) {
    seletorPerfilWrap.classList.toggle("hidden", lista.length <= 1);
  }
  if (btnRemoverUsuario) {
    btnRemoverUsuario.classList.toggle("hidden", lista.length === 0);
  }
  return ativo;
}

function entrarOuCadastrarUsuario(nomeDigitado) {
  const nome = String(nomeDigitado || "").trim();
  if (!nome) {
    mostrarErroLogin("Digite um nome de usuário ou e-mail para continuar.");
    return false;
  }
  const id = gerarIdUsuario(nome);
  if (perfisBloqueadosSet.has(id)) {
    mostrarErroLogin(`O usuário "${id}" está protegido durante o modo remoto.`);
    return false;
  }
  const lista = carregarListaPerfis();
  const existente = lista.find((u) => u.id === id);
  if (existente) {
    existente.nome = nome;
  } else {
    lista.push({ id, nome });
  }
  salvarListaPerfis(lista);
  localStorage.setItem("renalcheck_perfil", id);
  atualizarInterfacePerfis();
  resultadoCard.classList.add("hidden");
  historicoCache = null;
  mostrarStatus(`Conectado como "${nome}".`, "ok");
  carregarHistorico(true);
  return true;
}

if (btnLoginInicial) {
  btnLoginInicial.addEventListener("click", () => {
    if (entrarOuCadastrarUsuario(inputLoginInicial.value)) {
      inputLoginInicial.value = "";
    }
  });
  inputLoginInicial.addEventListener("keydown", (e) => {
    if (e.key === "Enter") btnLoginInicial.click();
  });
}

if (btnEntrarUsuario) {
  btnEntrarUsuario.addEventListener("click", () => {
    if (entrarOuCadastrarUsuario(inputNovoUsuario.value)) {
      inputNovoUsuario.value = "";
    }
  });
  inputNovoUsuario.addEventListener("keydown", (e) => {
    if (e.key === "Enter") btnEntrarUsuario.click();
  });
}

if (btnRemoverUsuario) {
  btnRemoverUsuario.addEventListener("click", () => {
    const atualId = perfilSelect.value;
    const nome = obterNomePerfilAtivo();
    if (!atualId || !confirm(`Remover "${nome}" da lista deste aparelho? (Os exames continuam salvos no banco.)`)) return;
    const novaLista = carregarListaPerfis().filter((u) => u.id !== atualId);
    salvarListaPerfis(novaLista);
    localStorage.removeItem("renalcheck_perfil");
    historicoCache = null;
    resultadoCard.classList.add("hidden");
    const prox = atualizarInterfacePerfis();
    if (prox) carregarHistorico(true);
  });
}

perfilSelect.addEventListener("change", () => {
  pararFala();
  localStorage.setItem("renalcheck_perfil", perfilSelect.value);
  atualizarInterfacePerfis();
  resultadoCard.classList.add("hidden");
  historicoCache = null;
  mostrarStatus(`Usuário alterado para "${obterNomePerfilAtivo()}".`, "info");
  carregarHistorico(false);
});

// Suporte a ?perfil= (ex.: rota /teste) e bloqueios do modo remoto
const perfilUrlRaw = new URLSearchParams(window.location.search).get("perfil");
if (perfilUrlRaw) {
  const idUrl = gerarIdUsuario(perfilUrlRaw);
  const listaUrl = carregarListaPerfis();
  if (!listaUrl.some((u) => u.id === idUrl)) {
    listaUrl.push({ id: idUrl, nome: perfilUrlRaw.trim() });
    salvarListaPerfis(listaUrl);
  }
  localStorage.setItem("renalcheck_perfil", idUrl);
}
atualizarInterfacePerfis();

fetch("/api/config")
  .then((r) => (r.ok ? r.json() : null))
  .then((cfg) => {
    if (!cfg || !Array.isArray(cfg.perfis_bloqueados)) return;
    perfisBloqueadosSet = new Set(cfg.perfis_bloqueados);
    const anterior = perfilSelect.value;
    const ativo = atualizarInterfacePerfis();
    if (ativo && ativo.id !== anterior) carregarHistorico(true);
  })
  .catch(() => { });

// --- Classificação de exames renais ---
function obterSetpoints(dadosHist) {
  return { ...SETPOINTS_PADRAO, ...(dadosHist?.setpoints || {}) };
}

function classificarChaveRenal(nome) {
  const n = normalizarTexto(nome);
  if (n.includes("potassio")) return "potassio";
  if (n.includes("fosforo")) return "fosforo";
  if (n.includes("sodio")) return "sodio";
  if (n.includes("calcio") && n.includes("corrig")) return "calcio_corrigido";
  if (n.includes("calcio")) return "calcio_total";
  if (n.includes("ureia") && (n.includes("pos") || n.includes("hd"))) return "ureia_pos_hd";
  if (n === "ureia" || n.startsWith("ureia ")) return "ureia";
  if (n.includes("albumina")) return "albumina";
  if (n.includes("creatinina")) return "creatinina";
  return null;
}

function avaliarExameIndividual(ex, sp) {
  const chave = classificarChaveRenal(ex.nome_exibicao);
  const val = ex.valor_num !== null && ex.valor_num !== undefined ? Number(ex.valor_num) : null;
  if (val === null || Number.isNaN(val)) {
    return { nivel: "info", pill: "📄 Registrado", pillCls: "pill-info", cardCls: "", prioridade: 4, metaCurta: "" };
  }

  if (chave === "potassio") {
    if (val >= Number(sp.potassio_critico)) {
      return { nivel: "critico", pill: "🚨 CRÍTICO", pillCls: "pill-critico", cardCls: "exam-card-critico", prioridade: 0, metaCurta: `Alerta: ${formatarNumBr(sp.potassio_alerta)} · Crítico: ${formatarNumBr(sp.potassio_critico)} mEq/L` };
    }
    if (val >= Number(sp.potassio_alerta)) {
      return { nivel: "alto", pill: "⚠️ ALTO", pillCls: "pill-alto", cardCls: "exam-card-alto", prioridade: 1, metaCurta: `Alerta acima de ${formatarNumBr(sp.potassio_alerta)} mEq/L` };
    }
    if (val < 3.5) {
      return { nivel: "baixo", pill: "⬇️ BAIXO", pillCls: "pill-baixo", cardCls: "exam-card-baixo", prioridade: 1, metaCurta: "Referência do laudo: 3,5 a 5,1 mEq/L" };
    }
    return { nivel: "normal", pill: "✅ NA FAIXA", pillCls: "pill-normal", cardCls: "exam-card-normal", prioridade: 3, metaCurta: `Abaixo do alerta de ${formatarNumBr(sp.potassio_alerta)} mEq/L` };
  }

  if (chave === "fosforo") {
    if (val > Number(sp.fosforo_alerta)) {
      return { nivel: "alto", pill: "⚠️ ALTO", pillCls: "pill-alto", cardCls: "exam-card-alto", prioridade: 1, metaCurta: `Alerta acima de ${formatarNumBr(sp.fosforo_alerta)} mg/dL` };
    }
    return { nivel: "normal", pill: "✅ NA FAIXA", pillCls: "pill-normal", cardCls: "exam-card-normal", prioridade: 3, metaCurta: `Meta até ${formatarNumBr(sp.fosforo_alerta)} mg/dL` };
  }

  if (chave === "sodio") {
    if (val < Number(sp.sodio_min)) {
      return { nivel: "baixo", pill: "⬇️ BAIXO", pillCls: "pill-baixo", cardCls: "exam-card-baixo", prioridade: 1, metaCurta: `Faixa configurada: ${formatarNumBr(sp.sodio_min, 0)} a ${formatarNumBr(sp.sodio_max, 0)} mEq/L` };
    }
    if (val > Number(sp.sodio_max)) {
      return { nivel: "alto", pill: "⚠️ ALTO", pillCls: "pill-alto", cardCls: "exam-card-alto", prioridade: 1, metaCurta: `Faixa configurada: ${formatarNumBr(sp.sodio_min, 0)} a ${formatarNumBr(sp.sodio_max, 0)} mEq/L` };
    }
    return { nivel: "normal", pill: "✅ NA FAIXA", pillCls: "pill-normal", cardCls: "exam-card-normal", prioridade: 3, metaCurta: `Faixa configurada: ${formatarNumBr(sp.sodio_min, 0)} a ${formatarNumBr(sp.sodio_max, 0)} mEq/L` };
  }

  if (chave === "calcio_total") {
    if (val < Number(sp.calcio_min)) {
      return { nivel: "baixo", pill: "⬇️ BAIXO", pillCls: "pill-baixo", cardCls: "exam-card-baixo", prioridade: 2, metaCurta: `Mínimo configurado: ${formatarNumBr(sp.calcio_min)} mg/dL` };
    }
    if (val > 10.2) {
      return { nivel: "alto", pill: "⚠️ ALTO", pillCls: "pill-alto", cardCls: "exam-card-alto", prioridade: 2, metaCurta: "Referência adultos: 8,3 a 10,2 mg/dL" };
    }
    return { nivel: "normal", pill: "✅ NA FAIXA", pillCls: "pill-normal", cardCls: "exam-card-normal", prioridade: 3, metaCurta: "Referência adultos: 8,3 a 10,2 mg/dL" };
  }

  if (chave === "calcio_corrigido") {
    return { nivel: "info", pill: "🧪 Renal", pillCls: "pill-info", cardCls: "", prioridade: 4, metaCurta: "Cálcio ajustado pela albumina" };
  }

  if (chave === "ureia") {
    return { nivel: "info", pill: "🧪 Renal", pillCls: "pill-info", cardCls: "", prioridade: 4, metaCurta: "Avaliar com a equipe renal / diálise" };
  }

  if (chave === "ureia_pos_hd") {
    return { nivel: "info", pill: "🧪 Pós-HD", pillCls: "pill-info", cardCls: "", prioridade: 4, metaCurta: "Avaliada junto com a ureia pré-diálise" };
  }

  if (chave === "albumina") {
    return { nivel: "info", pill: "🧪 Nutrição", pillCls: "pill-info", cardCls: "", prioridade: 4, metaCurta: "" };
  }

  return { nivel: "info", pill: "📄 Registrado", pillCls: "pill-info", cardCls: "", prioridade: 5, metaCurta: "" };
}

function extrairResumoRenal(dadosHist) {
  const sp = obterSetpoints(dadosHist);
  const ultimos = dadosHist?.ultimos || [];
  const mapa = {};
  ultimos.forEach((ex) => {
    const ch = classificarChaveRenal(ex.nome_exibicao);
    if (!ch) return;
    if (!mapa[ch] || String(ex.data_coleta || "") >= String(mapa[ch].data_coleta || "")) {
      mapa[ch] = ex;
    }
  });

  // Produto Ca x P mais recente
  let caP = null;
  const listaCaP = dadosHist?.produtos_ca_p || [];
  if (listaCaP.length > 0) {
    caP = [...listaCaP].sort((a, b) => String(b.data_coleta || "").localeCompare(String(a.data_coleta || "")))[0];
  } else if (mapa.calcio_total?.valor_num && mapa.fosforo?.valor_num && mapa.calcio_total.data_coleta === mapa.fosforo.data_coleta) {
    caP = {
      data_coleta: mapa.fosforo.data_coleta,
      ca_total: mapa.calcio_total.valor_num,
      fosforo: mapa.fosforo.valor_num,
      produto_ca_p: Number((Number(mapa.calcio_total.valor_num) * Number(mapa.fosforo.valor_num)).toFixed(2)),
    };
  }

  const alertas = [];
  let temCritico = false;

  if (mapa.potassio) {
    const av = avaliarExameIndividual(mapa.potassio, sp);
    if (av.nivel === "critico") {
      temCritico = true;
      alertas.push({ chave: "potassio", nivel: "critico", curto: `Potássio ${formatarValor(mapa.potassio)} (CRÍTICO)`, ex: mapa.potassio });
    } else if (av.nivel === "alto" || av.nivel === "baixo") {
      alertas.push({ chave: "potassio", nivel: av.nivel, curto: `Potássio ${formatarValor(mapa.potassio)} (${av.nivel.toUpperCase()})`, ex: mapa.potassio });
    }
  }
  if (mapa.fosforo) {
    const av = avaliarExameIndividual(mapa.fosforo, sp);
    if (av.nivel === "alto") {
      alertas.push({ chave: "fosforo", nivel: "alto", curto: `Fósforo ${formatarValor(mapa.fosforo)} (ALTO)`, ex: mapa.fosforo });
    }
  }
  if (caP && Number(caP.produto_ca_p) >= 55) {
    alertas.push({ chave: "ca_p", nivel: "alto", curto: `Ca × P ${formatarNumBr(caP.produto_ca_p)} (ALTO)` });
  }
  if (mapa.sodio) {
    const av = avaliarExameIndividual(mapa.sodio, sp);
    if (av.nivel === "alto" || av.nivel === "baixo") {
      alertas.push({ chave: "sodio", nivel: av.nivel, curto: `Sódio ${formatarValor(mapa.sodio)} (${av.nivel.toUpperCase()})`, ex: mapa.sodio });
    }
  }
  if (mapa.calcio_total) {
    const av = avaliarExameIndividual(mapa.calcio_total, sp);
    if (av.nivel === "alto" || av.nivel === "baixo") {
      alertas.push({ chave: "calcio_total", nivel: av.nivel, curto: `Cálcio ${formatarValor(mapa.calcio_total)} (${av.nivel.toUpperCase()})`, ex: mapa.calcio_total });
    }
  }

  return { sp, mapa, caP, alertas, temCritico, totalRegistros: dadosHist?.total_registros || 0 };
}

function atualizarBannerInicio(dadosHist) {
  const resumo = extrairResumoRenal(dadosHist);

  // Atualiza badge da aba Exames
  if (resumo.alertas.length > 0) {
    navExamesBadge.textContent = String(resumo.alertas.length);
    navExamesBadge.classList.remove("hidden");
  } else {
    navExamesBadge.classList.add("hidden");
  }

  if (resumo.totalRegistros === 0) {
    homeExamBanner.className = "exam-banner exam-banner-vazio";
    homeExamBanner.innerHTML = `
      <p class="exam-banner-title">📋 Nenhum exame salvo neste perfil ainda</p>
      <p class="exam-banner-text">Guarde um exame para o app cruzar automaticamente com as fotos dos alimentos.</p>
    `;
    return;
  }

  const dataRef =
    resumo.mapa.potassio?.data_coleta ||
    resumo.mapa.fosforo?.data_coleta ||
    resumo.mapa.sodio?.data_coleta ||
    (dadosHist?.ultimos?.[0]?.data_coleta ?? "");

  if (resumo.alertas.length > 0) {
    const cls = resumo.temCritico ? "exam-banner-critico" : "exam-banner-atencao";
    const icone = resumo.temCritico ? "🚨" : "⚠️";
    const titulo = resumo.temCritico
      ? `${icone} Atenção urgente nos exames (${formatarDataBr(dataRef)})`
      : `${icone} Pontos de atenção nos exames (${formatarDataBr(dataRef)})`;
    const listaCurta = resumo.alertas.slice(0, 3).map((a) => a.curto).join(" · ");
    const textoFalaResumo = montarTextoVozExames(dadosHist);

    homeExamBanner.className = `exam-banner ${cls}`;
    homeExamBanner.innerHTML = `
      <div class="exam-banner-head">
        <p class="exam-banner-title">${escapeHtml(titulo)}</p>
        <button id="btnOuvirBanner" type="button" class="btn-voice btn-compact">🔊 Ouvir</button>
      </div>
      <p class="exam-banner-text"><strong>${escapeHtml(listaCurta)}</strong></p>
      ${resumo.temCritico ? `<p class="exam-banner-text">Confirme sempre os valores críticos com a sua equipe médica.</p>` : ""}
    `;
    const btnOuvirBanner = document.getElementById("btnOuvirBanner");
    btnOuvirBanner.dataset.labelPlay = "🔊 Ouvir";
    btnOuvirBanner.addEventListener("click", () => falarTexto(textoFalaResumo, btnOuvirBanner));
  } else {
    homeExamBanner.className = "exam-banner exam-banner-ok";
    homeExamBanner.innerHTML = `
      <div class="exam-banner-head">
        <p class="exam-banner-title">✅ Últimos exames salvos (${formatarDataBr(dataRef)})</p>
        <button id="btnOuvirBanner" type="button" class="btn-voice btn-compact">🔊 Ouvir</button>
      </div>
      <p class="exam-banner-text">Nenhum valor renal fora das metas configuradas.</p>
    `;
    const btnOuvirBanner = document.getElementById("btnOuvirBanner");
    btnOuvirBanner.dataset.labelPlay = "🔊 Ouvir";
    btnOuvirBanner.addEventListener("click", () => falarTexto(montarTextoVozExames(dadosHist), btnOuvirBanner));
  }
}

function montarTextoVozExames(dadosHist) {
  const resumo = extrairResumoRenal(dadosHist);
  if (resumo.totalRegistros === 0) {
    return "Você ainda não tem exames salvos neste perfil.";
  }
  const dataRef =
    resumo.mapa.potassio?.data_coleta ||
    resumo.mapa.fosforo?.data_coleta ||
    (dadosHist?.ultimos?.[0]?.data_coleta ?? "");
  const partes = [`Resumo dos seus exames de ${formatarDataVoz(dataRef) || "sua última coleta"}.`];

  if (resumo.mapa.potassio) {
    const av = avaliarExameIndividual(resumo.mapa.potassio, resumo.sp);
    if (av.nivel === "critico") {
      partes.push(`Atenção crítica: potássio em ${formatarValor(resumo.mapa.potassio)}, acima do limite crítico de ${formatarNumBr(resumo.sp.potassio_critico)}. Fale com a sua equipe médica.`);
    } else if (av.nivel === "alto") {
      partes.push(`Atenção: potássio alto, em ${formatarValor(resumo.mapa.potassio)}.`);
    } else {
      partes.push(`Potássio em ${formatarValor(resumo.mapa.potassio)}.`);
    }
  }
  if (resumo.mapa.fosforo) {
    const av = avaliarExameIndividual(resumo.mapa.fosforo, resumo.sp);
    if (av.nivel === "alto") {
      partes.push(`Fósforo alto, em ${formatarValor(resumo.mapa.fosforo)}, acima da meta de ${formatarNumBr(resumo.sp.fosforo_alerta)}.`);
    } else {
      partes.push(`Fósforo em ${formatarValor(resumo.mapa.fosforo)}.`);
    }
  }
  if (resumo.caP) {
    const valCaP = Number(resumo.caP.produto_ca_p);
    if (valCaP >= 55) {
      partes.push(`Produto cálcio vezes fósforo alto, em ${formatarNumBr(valCaP)}.`);
    }
  }
  if (resumo.mapa.sodio) {
    partes.push(`Sódio em ${formatarValor(resumo.mapa.sodio)}.`);
  }
  if (resumo.mapa.calcio_total) {
    const av = avaliarExameIndividual(resumo.mapa.calcio_total, resumo.sp);
    if (av.nivel === "baixo") {
      partes.push(`Cálcio total baixo, em ${formatarValor(resumo.mapa.calcio_total)}.`);
    } else {
      partes.push(`Cálcio total em ${formatarValor(resumo.mapa.calcio_total)}.`);
    }
  }
  if (resumo.mapa.ureia) {
    partes.push(`Ureia em ${formatarValor(resumo.mapa.ureia)}.`);
  }
  return partes.join(" ");
}

// --- Detector de aditivos de fósforo e potássio (ANVISA / INS) ---
function detectarAditivos(ingredientesTexto) {
  const norm = normalizarTexto(ingredientesTexto);
  const fosforo = [];
  const potassio = [];
  if (!norm) return { fosforo, potassio };

  const padroesFosforo = [
    { re: /acido fosforico/, nome: "ácido fosfórico" },
    { re: /tripolifosfat\w*/, nome: "tripolifosfato" },
    { re: /polifosfat\w*/, nome: "polifosfato" },
    { re: /pirofosfat\w*/, nome: "pirofosfato" },
    { re: /metafosfat\w*/, nome: "metafosfato" },
    { re: /difosfat\w*/, nome: "difosfato" },
    { re: /trifosfat\w*/, nome: "trifosfato" },
    { re: /fosfat\w*/, nome: "fosfato" },
    { re: /\b(?:ins|e)\s*338\b/, nome: "INS 338 (ácido fosfórico)" },
    { re: /\b(?:ins|e)\s*339\b/, nome: "INS 339 (fosfato de sódio)" },
    { re: /\b(?:ins|e)\s*340\b/, nome: "INS 340 (fosfato de potássio)" },
    { re: /\b(?:ins|e)\s*341\b/, nome: "INS 341 (fosfato de cálcio)" },
    { re: /\b(?:ins|e)\s*343\b/, nome: "INS 343 (fosfato de magnésio)" },
    { re: /\b(?:ins|e)\s*450\b/, nome: "INS 450 (difosfato/pirofosfato)" },
    { re: /\b(?:ins|e)\s*451\b/, nome: "INS 451 (trifosfato)" },
    { re: /\b(?:ins|e)\s*452\b/, nome: "INS 452 (polifosfato)" },
  ];

  const padroesPotassio = [
    { re: /cloreto de potassio/, nome: "cloreto de potássio" },
    { re: /sorbato de potassio/, nome: "sorbato de potássio" },
    { re: /citrato de potassio|citrato tri-?potassico/, nome: "citrato de potássio" },
    { re: /fosfato de potassio/, nome: "fosfato de potássio" },
    { re: /aces{1,2}ulfame de potassio/, nome: "acesulfame de potássio" },
    { re: /metabissulfito de potassio/, nome: "metabissulfito de potássio" },
    { re: /bissulfito de potassio/, nome: "bissulfito de potássio" },
    { re: /sulfito de potassio/, nome: "sulfito de potássio" },
    { re: /\bsal light\b|\bsal diet\b/, nome: "sal light/diet (pode conter potássio)" },
    { re: /\b(?:ins|e)\s*202\b/, nome: "INS 202 (sorbato de potássio)" },
    { re: /\b(?:ins|e)\s*224\b/, nome: "INS 224 (metabissulfito de potássio)" },
    { re: /\b(?:ins|e)\s*225\b/, nome: "INS 225 (sulfito de potássio)" },
    { re: /\b(?:ins|e)\s*332\b/, nome: "INS 332 (citrato de potássio)" },
    { re: /\b(?:ins|e)\s*340\b/, nome: "INS 340 (fosfato de potássio)" },
    { re: /\b(?:ins|e)\s*508\b/, nome: "INS 508 (cloreto de potássio)" },
    { re: /\b(?:ins|e)\s*950\b/, nome: "INS 950 (acesulfame de potássio)" },
  ];

  // Evita duplicar rótulo "fosfato" quando já encontrou subtipo mais específico
  let achouFosfatoEspecifico = false;
  for (const p of padroesFosforo) {
    if (p.nome === "fosfato" && achouFosfatoEspecifico) continue;
    if (p.re.test(norm)) {
      if (!fosforo.includes(p.nome)) fosforo.push(p.nome);
      if (p.nome !== "fosfato" && p.nome.includes("fosfat")) achouFosfatoEspecifico = true;
    }
  }
  for (const p of padroesPotassio) {
    if (p.re.test(norm) && !potassio.includes(p.nome)) potassio.push(p.nome);
  }
  return { fosforo, potassio };
}

// --- Cruzamento inteligente: alimento/rótulo × exames salvos ---
function avaliarAlimentoComExames(d, dadosHist) {
  const resumo = extrairResumoRenal(dadosHist);
  const sp = resumo.sp;
  const aditivos = detectarAditivos(d.ingredientes_texto || "");
  const motivos = [];
  const avisosNaoDeclarados = [];

  const nomeProd = d.alimento_identificado || d.produto || "Alimento analisado";
  const kEx = resumo.mapa.potassio;
  const pEx = resumo.mapa.fosforo;
  const naEx = resumo.mapa.sodio;
  const caPVal = resumo.caP ? Number(resumo.caP.produto_ca_p) : null;

  const kAlto = kEx && kEx.valor_num !== null && Number(kEx.valor_num) >= Number(sp.potassio_alerta);
  const kCritico = kEx && kEx.valor_num !== null && Number(kEx.valor_num) >= Number(sp.potassio_critico);
  const pAlto = (pEx && pEx.valor_num !== null && Number(pEx.valor_num) > Number(sp.fosforo_alerta)) || (caPVal !== null && caPVal >= 55);

  // Nível inicial vindo do backend (suporta futuro veredito_pessoal ou classificação atual)
  const ordem = { MAIS_SEGURO: 0, VERIFICAR: 1, MODERAR: 2, EVITAR: 3 };
  let nivel = "MAIS_SEGURO";

  if (d.veredito_pessoal && ordem[d.veredito_pessoal] !== undefined) {
    nivel = d.veredito_pessoal;
  } else if (d.classificacao === "VERMELHO") {
    nivel = "EVITAR";
  } else if (d.classificacao === "AMARELO") {
    nivel = "MODERAR";
  }

  const elevar = (novoNivel) => {
    if (ordem[novoNivel] > ordem[nivel]) nivel = novoNivel;
  };

  // Checa Sódio contra meta configurada (padrão ANVISA IN 75/2020: 600 mg/100g sólido, 300 mg/100ml líquido)
  const tipoNorm = normalizarTexto(d.tipo_alimento || "");
  const ehLiquido = tipoNorm.includes("liq");
  const limSodio = ehLiquido ? Number(sp.sodio_rotulo_liquido_100ml) : Number(sp.sodio_rotulo_solido_100g);
  const baseSodio = ehLiquido ? "100 ml" : "100 g";
  if (d.sodio_mg_por_100 !== null && d.sodio_mg_por_100 !== undefined) {
    const naMg = Number(d.sodio_mg_por_100);
    if (naMg >= limSodio) {
      elevar("EVITAR");
      motivos.push(`Sódio alto: ${formatarNumBr(naMg)} mg por ${baseSodio} (limite configurado: ${formatarNumBr(limSodio, 0)} mg).`);
    } else if (naMg >= limSodio * 0.5) {
      elevar("MODERAR");
      motivos.push(`Sódio intermediário: ${formatarNumBr(naMg)} mg por ${baseSodio}.`);
    }
  }
  if (naEx && naEx.valor_num !== null && (Number(naEx.valor_num) > Number(sp.sodio_max) || Number(naEx.valor_num) < Number(sp.sodio_min))) {
    motivos.push(`Seu último exame de sódio (${formatarDataBr(naEx.data_coleta)}) estava em ${formatarValor(naEx)}, fora da faixa configurada (${formatarNumBr(sp.sodio_min, 0)} a ${formatarNumBr(sp.sodio_max, 0)}).`);
  }

  // Checa Potássio (aditivos + valor declarado + exame)
  const kDecl = d.potassio_mg_por_100 !== null && d.potassio_mg_por_100 !== undefined && Number(d.potassio_mg_por_100) > 0;
  if (aditivos.potassio.length > 0) {
    if (kCritico || kAlto) {
      elevar("EVITAR");
      motivos.push(`Contém aditivo de potássio (${aditivos.potassio.join(", ")}) e seu último potássio (${formatarDataBr(kEx.data_coleta)}) estava em ${formatarValor(kEx)}.`);
    } else {
      elevar("MODERAR");
      motivos.push(`Contém aditivo de potássio: ${aditivos.potassio.join(", ")}.`);
    }
  } else if (kDecl && (kCritico || kAlto)) {
    elevar(kCritico ? "EVITAR" : "MODERAR");
    motivos.push(`Declara ${formatarNumBr(d.potassio_mg_por_100)} mg de potássio por ${baseSodio} e seu último potássio (${formatarDataBr(kEx.data_coleta)}) estava em ${formatarValor(kEx)}.`);
  } else if ((d.potassio_mg_por_100 === null || d.potassio_mg_por_100 === undefined) && (kCritico || kAlto)) {
    avisosNaoDeclarados.push(`O rótulo não informou potássio — isso não garante que seja livre de potássio. Seu exame (${formatarDataBr(kEx.data_coleta)}) estava em ${formatarValor(kEx)}.`);
    if (nivel === "MAIS_SEGURO") nivel = "VERIFICAR";
  }

  // Checa Fósforo (aditivos + valor declarado + exame / Ca x P)
  const pDecl = d.fosforo_mg_por_100 !== null && d.fosforo_mg_por_100 !== undefined && Number(d.fosforo_mg_por_100) > 0;
  if (aditivos.fosforo.length > 0) {
    if (pAlto) {
      elevar("EVITAR");
      const detalhesEx = [];
      if (pEx) detalhesEx.push(`fósforo em ${formatarValor(pEx)}`);
      if (caPVal !== null && caPVal >= 55) detalhesEx.push(`Ca × P em ${formatarNumBr(caPVal)}`);
      const sufixoEx = detalhesEx.length > 0 ? ` e seu exame recente mostrou ${detalhesEx.join(" e ")}` : "";
      motivos.push(`Contém aditivo de fósforo (${aditivos.fosforo.join(", ")})${sufixoEx}.`);
    } else {
      elevar("MODERAR");
      motivos.push(`Contém aditivo de fósforo: ${aditivos.fosforo.join(", ")}.`);
    }
  } else if (pDecl && pAlto) {
    elevar("MODERAR");
    motivos.push(`Declara ${formatarNumBr(d.fosforo_mg_por_100)} mg de fósforo por ${baseSodio}${pEx ? `, e seu último fósforo está em ${formatarValor(pEx)}` : ""}.`);
  } else if ((d.fosforo_mg_por_100 === null || d.fosforo_mg_por_100 === undefined) && pAlto) {
    avisosNaoDeclarados.push(`O rótulo não informou fósforo — isso não garante que seja livre de fósforo.${pEx ? ` Seu exame (${formatarDataBr(pEx.data_coleta)}) estava em ${formatarValor(pEx)}.` : ""}`);
    if (nivel === "MAIS_SEGURO") nivel = "VERIFICAR";
  }

  // Acrescenta motivos retornados pelo backend sem repetir
  (d.motivos || []).forEach((m) => {
    if (m && !motivos.includes(m)) motivos.push(m);
  });

  // Se não há exames salvos, deixa isso transparente
  if (resumo.totalRegistros === 0) {
    avisosNaoDeclarados.push("Ainda não há exames salvos neste perfil; a avaliação considerou apenas os dados do rótulo/foto.");
  }

  // Textos finais claros e acolhedores
  const metaVisual = {
    EVITAR: { icone: "⛔", kicker: "Sinal vermelho", titulo: d.veredito_titulo || "Melhor evitar agora" },
    MODERAR: { icone: "⚠️", kicker: "Sinal amarelo", titulo: d.veredito_titulo || "Atenção: consumir com moderação" },
    VERIFICAR: { icone: "🔎", kicker: "Confira antes", titulo: d.veredito_titulo || "Faltam dados no rótulo" },
    MAIS_SEGURO: { icone: "✅", kicker: "Sinal verde", titulo: d.veredito_titulo || "Opção mais segura pelo rótulo" },
  }[nivel];

  let explicacao = d.explicacao_simples || "";
  if (!explicacao) {
    if (nivel === "EVITAR") {
      explicacao = "Pelo que foi lido na foto e nos seus últimos exames, o mais seguro agora é evitar este alimento ou conversar com sua equipe renal antes de consumir.";
    } else if (nivel === "MODERAR") {
      explicacao = "Este alimento pede cuidado na quantidade. Confira os motivos abaixo e siga a orientação da sua nutricionista ou nefrologista.";
    } else if (nivel === "VERIFICAR") {
      explicacao = "Não foram encontrados aditivos proibidos no que foi lido, mas o rótulo não traz todos os minerais e seus exames recentes têm valores em alerta. Na dúvida, consulte a equipe renal.";
    } else {
      explicacao = "Nos dados visíveis da foto e nos exames salvos, não apareceu alerta alto de sódio ou aditivos de potássio e fósforo.";
    }
  }

  // Texto natural para leitura por voz
  let textoVoz = d.texto_voz || "";
  if (!textoVoz) {
    const partes = [`${nomeProd}. ${metaVisual.titulo}. ${explicacao}`];
    if (motivos.length > 0) partes.push(motivos.slice(0, 3).join(" "));
    if (d.alternativa_sugerida) partes.push(`Sugestão: ${d.alternativa_sugerida}`);
    if (avisosNaoDeclarados.length > 0) partes.push(avisosNaoDeclarados[0]);
    textoVoz = partes.join(" ");
  }

  return {
    nivel,
    icone: metaVisual.icone,
    kicker: metaVisual.kicker,
    titulo: metaVisual.titulo,
    nomeProd,
    explicacao,
    alternativa: d.alternativa_sugerida || "",
    motivos,
    avisosNaoDeclarados,
    resumoEducativo: d.resumo_educativo || "",
    textoVoz,
    temExames: resumo.totalRegistros > 0,
  };
}

// --- Envio de foto do alimento ou rótulo ---
async function enviarFotoAlimento(file) {
  if (!file) return;
  pararFala();
  abrirAba("inicio");
  uploadExameCard.classList.add("hidden");

  if (fotoPreviewUrl) {
    URL.revokeObjectURL(fotoPreviewUrl);
    fotoPreviewUrl = null;
  }
  if ((file.type || "").startsWith("image/")) {
    fotoPreviewUrl = URL.createObjectURL(file);
  }

  mostrarStatus("Lendo a foto e cruzando com os seus exames…", "info", true);
  resultadoCard.classList.add("hidden");

  const form = new FormData();
  form.append("arquivo", file);

  try {
    const [resRotulo, resHist] = await Promise.allSettled([
      fetch("/api/analisar-rotulo", { method: "POST", headers: getHeaders(), body: form }),
      fetch("/api/historico", { headers: getHeaders() }),
    ]);

    if (resRotulo.status !== "fulfilled") {
      throw new Error("Não consegui falar com o servidor agora. Confira se o app está aberto no computador.");
    }
    const resp = resRotulo.value;
    const data = await lerJsonSeguro(resp, "Erro ao analisar a foto.");

    if (resHist.status === "fulfilled" && resHist.value.ok) {
      try {
        historicoCache = await lerJsonSeguro(resHist.value, "Erro ao atualizar histórico.");
        atualizarBannerInicio(historicoCache);
      } catch (_) {
        // Mantém o histórico em cache se a resposta auxiliar não for JSON válido
      }
    }

    renderRotulo(data, historicoCache);
    ocultarStatus();

    // Tenta falar automaticamente se o usuário ativou (iPhone Safari pode exigir 1 toque)
    if (chkAutoFala.checked && textoVozAtual) {
      const btnOuvir = document.getElementById("btnOuvirResultado");
      falarTexto(textoVozAtual, btnOuvir);
    }
  } catch (err) {
    mostrarStatus(err.message || "Erro ao ler a foto.", "erro");
  }
}

inputRotuloCamera.addEventListener("change", () => {
  const file = inputRotuloCamera.files?.[0];
  inputRotuloCamera.value = "";
  enviarFotoAlimento(file);
});

inputRotuloGaleria.addEventListener("change", () => {
  const file = inputRotuloGaleria.files?.[0];
  inputRotuloGaleria.value = "";
  enviarFotoAlimento(file);
});

// --- Upload guiado de exame ---
btnAbrirUploadExame.addEventListener("click", () => {
  pararFala();
  uploadExameCard.classList.remove("hidden");
  uploadExameCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
});

btnFecharUploadExame.addEventListener("click", () => {
  uploadExameCard.classList.add("hidden");
});

btnExame.addEventListener("click", () => {
  if (!chkAnonimizado.checked) {
    mostrarStatus("Marque a caixa acima confirmando que o exame está sem nome e CPF antes de enviar.", "erro");
    return;
  }
  inputExame.value = "";
  inputExame.click();
});

inputExame.addEventListener("change", async () => {
  const files = Array.from(inputExame.files || []);
  if (files.length === 0) return;

  pararFala();
  resultadoCard.classList.add("hidden");

  const incluirSorologias = chkIncluirSorologias.checked ? "true" : "false";
  let salvos = 0;
  let ultimoSucesso = null;
  const falhas = [];

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const progresso = files.length > 1 ? `(${i + 1} de ${files.length}) ` : "";
      mostrarStatus(
        `Lendo ${progresso}"${file.name}". PDFs com várias páginas podem levar alguns segundos…`,
        "info",
        true
      );

      const form = new FormData();
      form.append("arquivo", file);
      form.append("incluir_sorologias", incluirSorologias);

      try {
        const resp = await fetch("/api/analisar-exame", {
          method: "POST",
          headers: getHeaders(),
          body: form,
        });
        const data = await lerJsonSeguro(resp, `Erro ao ler "${file.name}".`);
        salvos += 1;
        ultimoSucesso = data;
      } catch (err) {
        falhas.push(`${file.name}: ${err.message || "erro ao ler o exame"}`);
      }
    }
  } finally {
    inputExame.value = "";
  }

  if (salvos > 0) {
    uploadExameCard.classList.add("hidden");
    renderResultadoExame(ultimoSucesso);
    carregarHistorico(true);
  }

  if (falhas.length === 0) {
    if (files.length === 1) {
      ocultarStatus();
    } else {
      mostrarStatus(
        `${salvos} de ${files.length} exames enviados e salvos! (Abaixo está o resumo do último.)`,
        "ok"
      );
    }
  } else {
    const prefixo = salvos > 0 ? `${salvos} de ${files.length} salvos. ` : "";
    mostrarStatus(`${prefixo}Falha em: ${falhas.join(" | ")}`, "erro");
  }
});

// --- Renderização do veredito de alimento ---
function renderRotulo(d, dadosHist) {
  const aval = avaliarAlimentoComExames(d, dadosHist);
  textoVozAtual = aval.textoVoz;

  const val = (v, unit) =>
    v !== null && v !== undefined ? `${Number(v).toLocaleString("pt-BR")} ${unit}` : "Não informado";

  const ehLiquido = normalizarTexto(d.tipo_alimento || "").includes("liq");
  const baseLabel = ehLiquido ? "100 ml" : "100 g";
  const ehSemRotulo = d.origem_leitura === "alimento_sem_rotulo";
  const legendaBase = ehSemRotulo
    ? `Valores estimados por ${baseLabel} (foto sem rótulo — confira com sua equipe)`
    : `Valores lidos por ${baseLabel}`;

  const motivosHtml = aval.motivos.map((m) => `<li>${escapeHtml(m)}</li>`).join("");
  const naoDeclHtml = aval.avisosNaoDeclarados.map((m) => `<div class="alerta-box alerta-aviso">${escapeHtml(m)}</div>`).join("");

  resultadoCard.classList.remove("hidden");
  resultadoCard.innerHTML = `
    <div class="verdict-card verdict-${escapeHtml(aval.nivel)}">
      <div class="verdict-header">
        <span class="verdict-icon" aria-hidden="true">${aval.icone}</span>
        <div>
          <p class="verdict-kicker">${escapeHtml(aval.kicker)}</p>
          <h2 class="verdict-title">${escapeHtml(aval.titulo)}</h2>
          <p class="verdict-product">${escapeHtml(aval.nomeProd)}</p>
        </div>
      </div>

      <p class="muted" style="margin:0;font-size:0.82rem;font-weight:700;text-align:center;">${escapeHtml(legendaBase)}</p>
      <div class="nutrient-grid">
        <div class="nutrient-tile" style="border:2px solid rgba(15,23,42,0.2);text-align:center;padding:12px 10px;">
          <div class="nutrient-name">Sódio</div>
          <div class="nutrient-val" style="font-size:1.25rem;">${escapeHtml(val(d.sodio_mg_por_100, "mg"))}</div>
          ${d.sodio_mg_porcao !== null && d.sodio_mg_porcao !== undefined ? `<div class="nutrient-sub">Porção: ${escapeHtml(val(d.sodio_mg_porcao, "mg"))}</div>` : ""}
        </div>
        <div class="nutrient-tile" style="border:2px solid rgba(15,23,42,0.2);text-align:center;padding:12px 10px;">
          <div class="nutrient-name">Potássio</div>
          <div class="nutrient-val" style="font-size:1.25rem;">${escapeHtml(val(d.potassio_mg_por_100, "mg"))}</div>
        </div>
        <div class="nutrient-tile" style="border:2px solid rgba(15,23,42,0.2);text-align:center;padding:12px 10px;">
          <div class="nutrient-name">Fósforo</div>
          <div class="nutrient-val" style="font-size:1.25rem;">${escapeHtml(val(d.fosforo_mg_por_100, "mg"))}</div>
        </div>
      </div>

      <button id="btnOuvirResultado" type="button" class="btn-voice">🔊 Ouvir Resposta</button>

      ${fotoPreviewUrl ? `<img class="preview-thumb" src="${fotoPreviewUrl}" alt="Foto enviada" />` : ""}

      <p class="verdict-explanation">${escapeHtml(aval.explicacao)}</p>

      ${aval.alternativa ? `<div class="alerta-box alerta-ok"><strong>Sugestão:</strong> ${escapeHtml(aval.alternativa)}</div>` : ""}

      ${motivosHtml ? `<ul class="verdict-list">${motivosHtml}</ul>` : ""}

      ${naoDeclHtml}

      <details class="acc">
        <summary>Ver ingredientes e detalhes</summary>
        <div class="acc-body">
          ${d.tipo_alimento || d.porcao_texto ? `<p class="muted" style="margin:0;">Tipo: ${escapeHtml(d.tipo_alimento || "—")} · Porção: ${escapeHtml(d.porcao_texto || "—")}</p>` : ""}
          ${aval.resumoEducativo ? `<p style="margin:0;">${escapeHtml(aval.resumoEducativo)}</p>` : ""}
          <p class="muted" style="margin:0;"><strong>Ingredientes lidos:</strong> ${escapeHtml(d.ingredientes_texto || "Não visíveis na foto.")}</p>
        </div>
      </details>

      <p class="muted" style="margin:0;text-align:center;">Apoio educativo pelos exames salvos — na dúvida, confirme com sua equipe renal.</p>
    </div>
  `;

  const btnOuvir = document.getElementById("btnOuvirResultado");
  btnOuvir.dataset.labelPlay = "🔊 Ouvir Resposta";
  btnOuvir.addEventListener("click", () => falarTexto(textoVozAtual, btnOuvir));
  resultadoCard.scrollIntoView({ behavior: "smooth", block: "start" });
}

// --- Renderização após upload de exame ---
function renderResultadoExame(d) {
  const criticos = d.alertas_clinicos || [];
  const qual = d.alertas_qualidade || [];
  const lista = d.exames_processados || [];

  const resumoVoz = [
    `Leitura do exame concluída. ${d.inseridos} novos registros salvos.`,
    ...criticos.slice(0, 4),
  ].join(" ");

  const cardsHtml = lista
    .map((ex) => `
      <div class="exam-card">
        <div class="exam-card-top">
          <span class="exam-name">${escapeHtml(limparNomeExame(ex.nome_exibicao))}</span>
          <span class="exam-meta">${formatarDataBr(ex.data_coleta)}</span>
        </div>
        <div class="exam-value">${escapeHtml(formatarValor(ex))}</div>
      </div>
    `)
    .join("");

  resultadoCard.classList.remove("hidden");
  resultadoCard.innerHTML = `
    <div class="actions-stack">
      <h2 class="card-title" style="margin:0;">✅ Exame salvo com sucesso!</h2>
      <p style="margin:0;">Novos: <strong>${d.inseridos}</strong> · Atualizados: <strong>${d.atualizados}</strong> · Repetidos ignorados: <strong>${d.duplicados_ignorados}</strong></p>
      <button id="btnOuvirExameSalvo" type="button" class="btn-voice">🔊 Ouvir Resumo</button>
      ${criticos.map((a) => `<div class="alerta-box alerta-critico">${escapeHtml(a)}</div>`).join("")}
      ${qual.length > 0 ? `<div class="alerta-box alerta-info"><strong>Ajustes de leitura:</strong><ul class="verdict-list" style="margin-top:6px;">${qual.map((a) => `<li>${escapeHtml(a)}</li>`).join("")}</ul></div>` : ""}
      <button id="btnIrParaExames" type="button" class="btn-primary">🧪 Ver Todos os Meus Exames</button>
      ${lista.length > 0 ? `<details class="acc"><summary>Ver valores lidos (${lista.length})</summary><div class="acc-body exam-cards">${cardsHtml}</div></details>` : ""}
    </div>
  `;

  const btnOuvir = document.getElementById("btnOuvirExameSalvo");
  btnOuvir.dataset.labelPlay = "🔊 Ouvir Resumo";
  btnOuvir.addEventListener("click", () => falarTexto(resumoVoz, btnOuvir));
  document.getElementById("btnIrParaExames").addEventListener("click", () => abrirAba("exames"));
  resultadoCard.scrollIntoView({ behavior: "smooth", block: "start" });
}

// --- Carregar histórico da API ---
async function carregarHistorico(silencioso = false) {
  if (!silencioso) {
    mostrarStatus("Carregando seus exames…", "info", true);
  }
  try {
    const resp = await fetch("/api/historico", { headers: getHeaders() });
    const d = await lerJsonSeguro(resp, "Erro ao carregar histórico.");
    historicoCache = d;
    atualizarBannerInicio(d);
    renderAbaExames(d);
    renderMetas(d);
    renderGerenciar(d);
    if (!silencioso) ocultarStatus();
  } catch (err) {
    if (!silencioso) mostrarStatus(err.message || "Erro ao carregar exames.", "erro");
    homeExamBanner.className = "exam-banner exam-banner-atencao";
    homeExamBanner.innerHTML = `
      <p class="exam-banner-title">⚠️ Não consegui carregar os exames</p>
      <p class="exam-banner-text">${escapeHtml(err.message || "Confira se o servidor está rodando.")}</p>
    `;
  }
}

// --- Renderizar aba Exames (cartões grandes, alertas primeiro, hemograma recolhido) ---
function renderAbaExames(d) {
  if (!d) {
    examesConteudo.innerHTML = `<div class="card"><p class="muted" style="margin:0;">Carregando exames…</p></div>`;
    return;
  }

  const sp = obterSetpoints(d);
  const resumo = extrairResumoRenal(d);
  const ultimos = d.ultimos || [];

  if (ultimos.length === 0) {
    examesConteudo.innerHTML = `
      <div class="card actions-stack">
        <h2 class="card-title">Meus Exames</h2>
        <p class="muted" style="margin:0;">Nenhum exame salvo neste perfil ainda.</p>
        <button id="btnVoltarEnviarExame" type="button" class="btn-secondary">📄 Guardar Primeiro Exame</button>
      </div>
    `;
    document.getElementById("btnVoltarEnviarExame").addEventListener("click", () => {
      const tabExames = document.getElementById("tabExames");
      if (tabExames && uploadExameCard.parentElement !== tabExames) {
        tabExames.insertBefore(uploadExameCard, examesConteudo);
      }
      uploadExameCard.classList.remove("hidden");
      uploadExameCard.scrollIntoView({ behavior: "smooth", block: "nearest" });

      const restaurarUpload = () => {
        if (
          resultadoCard &&
          resultadoCard.parentElement &&
          uploadExameCard.parentElement !== resultadoCard.parentElement
        ) {
          resultadoCard.parentElement.insertBefore(uploadExameCard, resultadoCard);
        }
      };
      const abaInicioBtn = document.querySelector('[data-tab="inicio"]');
      if (abaInicioBtn) abaInicioBtn.addEventListener("click", restaurarUpload, { once: true });
      const btnCancelar = document.getElementById("btnFecharUploadExame");
      if (btnCancelar) btnCancelar.addEventListener("click", restaurarUpload, { once: true });
    });
    return;
  }

  const renais = [];
  const outros = [];

  ultimos.forEach((ex) => {
    const ch = classificarChaveRenal(ex.nome_exibicao);
    const av = avaliarExameIndividual(ex, sp);
    const item = { ex, ch, av };
    if (ch) renais.push(item);
    else outros.push(item);
  });

  // Ordena exames renais por prioridade (crítico -> alto/baixo -> normal -> info)
  renais.sort((a, b) => a.av.prioridade - b.av.prioridade || String(a.ex.nome_exibicao).localeCompare(String(b.ex.nome_exibicao), "pt-BR"));

  const renderCard = ({ ex, av }) => {
    const refLonga = String(ex.ref_texto || "").trim();
    const mostrarRefRecolhida = refLonga.length > 42;
    return `
      <div class="exam-card ${escapeHtml(av.cardCls)}">
        <div class="exam-card-top">
          <span class="exam-name">${escapeHtml(limparNomeExame(ex.nome_exibicao))}</span>
          <span class="status-pill ${escapeHtml(av.pillCls)}">${escapeHtml(av.pill)}</span>
        </div>
        <div class="exam-value">${escapeHtml(formatarValor(ex))}</div>
        <div class="exam-meta">Coleta: ${formatarDataBr(ex.data_coleta)}${av.metaCurta ? ` · ${escapeHtml(av.metaCurta)}` : ""}</div>
        ${!mostrarRefRecolhida && refLonga && !av.metaCurta ? `<div class="exam-meta">Ref. laudo: ${escapeHtml(refLonga)}</div>` : ""}
        ${mostrarRefRecolhida ? `
          <details class="acc" style="margin-top:4px;">
            <summary style="min-height:44px;padding:8px 12px;font-size:0.84rem;">Ver referência do laudo</summary>
            <div class="acc-body" style="font-size:0.84rem;color:var(--muted);">${escapeHtml(refLonga)}</div>
          </details>
        ` : ""}
      </div>
    `;
  };

  // Card de Produto Ca x P (destaque visual claro)
  let cardCaPHtml = "";
  if (resumo.caP) {
    const valCaP = Number(resumo.caP.produto_ca_p);
    const alto = valCaP >= 55;
    cardCaPHtml = `
      <div class="exam-card ${alto ? "exam-card-alto" : "exam-card-normal"}">
        <div class="exam-card-top">
          <span class="exam-name">Produto Ca × P</span>
          <span class="status-pill ${alto ? "pill-alto" : "pill-normal"}">${alto ? "⚠️ ALTO" : "✅ NA FAIXA"}</span>
        </div>
        <div class="exam-value">${escapeHtml(formatarNumBr(valCaP))}</div>
        <div class="exam-meta">Coleta: ${formatarDataBr(resumo.caP.data_coleta)} · Cálcio ${escapeHtml(formatarNumBr(resumo.caP.ca_total))} × Fósforo ${escapeHtml(formatarNumBr(resumo.caP.fosforo))} (meta KDOQI: menor que 55)</div>
      </div>
    `;
  }

  const textoVozExames = montarTextoVozExames(d);

  examesConteudo.innerHTML = `
    <section class="card actions-stack">
      <h2 class="card-title" style="margin:0;">Seus Principais Exames</h2>
      <p class="muted" style="margin:0;">Valores de atenção aparecem primeiro. Para excluir registros ou editar metas, use a aba <strong>Ajustes</strong>.</p>
      <button id="btnOuvirExames" type="button" class="btn-voice">🔊 Ouvir Resumo dos Exames</button>
    </section>

    <section class="exam-cards">
      ${renais.map(renderCard).join("")}
      ${cardCaPHtml}
    </section>

    ${outros.length > 0 ? `
      <details class="acc">
        <summary>Ver Hemograma e Outros Exames (${outros.length})</summary>
        <div class="acc-body exam-cards">
          ${outros.map(renderCard).join("")}
        </div>
      </details>
    ` : ""}

    <p class="muted" style="text-align:center;margin:4px 0;">Total de registros salvos neste perfil: ${d.total_registros}</p>
  `;

  const btnOuvirExames = document.getElementById("btnOuvirExames");
  btnOuvirExames.dataset.labelPlay = "🔊 Ouvir Resumo dos Exames";
  btnOuvirExames.addEventListener("click", () => falarTexto(textoVozExames, btnOuvirExames));
}

// --- Metas configuráveis (em Ajustes -> recolhido) ---
function renderMetas(d) {
  const sp = obterSetpoints(d);
  metasContainer.innerHTML = `
    <div style="display:grid;gap:14px;">
      <div style="background:#f8fafc;border:1.5px solid var(--border);border-radius:14px;padding:12px;display:grid;gap:10px;">
        <div>
          <strong style="color:var(--blue-text);font-size:0.95rem;">🧪 Exames de sangue</strong>
          <p class="muted" style="margin:2px 0 0;font-size:0.82rem;">Define quando um resultado salvo na aba Exames gera alerta (e quando o app fica mais rigoroso ao avaliar alimentos).</p>
        </div>
        <div class="grid-sp">
          <label>Potássio alerta (mEq/L)<input id="sp_k_alerta" type="number" step="0.1" value="${escapeHtml(sp.potassio_alerta)}" /></label>
          <label>Potássio crítico (mEq/L)<input id="sp_k_crit" type="number" step="0.1" value="${escapeHtml(sp.potassio_critico)}" /></label>
          <label>Fósforo alerta (mg/dL)<input id="sp_p" type="number" step="0.1" value="${escapeHtml(sp.fosforo_alerta)}" /></label>
          <label>Sódio mín. (mEq/L)<input id="sp_na_min" type="number" step="1" value="${escapeHtml(sp.sodio_min)}" /></label>
          <label>Sódio máx. (mEq/L)<input id="sp_na_max" type="number" step="1" value="${escapeHtml(sp.sodio_max)}" /></label>
          <label>Cálcio mín. (mg/dL)<input id="sp_ca_min" type="number" step="0.1" value="${escapeHtml(sp.calcio_min)}" /></label>
        </div>
      </div>

      <div style="background:#f8fafc;border:1.5px solid var(--border);border-radius:14px;padding:12px;display:grid;gap:10px;">
        <div>
          <strong style="color:var(--teal-dark);font-size:0.95rem;">🍽️ Alimentos e rótulos</strong>
          <p class="muted" style="margin:2px 0 0;font-size:0.82rem;">Define a partir de quanto sódio o alimento recebe sinal amarelo (metade do limite) ou vermelho (limite atingido ou maior).</p>
        </div>
        <div class="grid-sp">
          <label>Sódio em sólidos (mg/100 g)<input id="sp_rot_sol" type="number" step="10" value="${escapeHtml(sp.sodio_rotulo_solido_100g)}" /></label>
          <label>Sódio em líquidos (mg/100 ml)<input id="sp_rot_liq" type="number" step="10" value="${escapeHtml(sp.sodio_rotulo_liquido_100ml)}" /></label>
        </div>
        <p class="muted" style="margin:0;font-size:0.8rem;">Potássio e fósforo em alimentos hoje não usam limite fixo em mg/100 g: o app detecta aditivos e cruza com os alertas dos seus exames de sangue acima.</p>
      </div>

      <button id="btnSalvarMetas" type="button" class="btn-primary">Salvar Metas</button>
    </div>
  `;
  document.getElementById("btnSalvarMetas").addEventListener("click", salvarSetpoints);
}

async function salvarSetpoints() {
  const body = {
    potassio_alerta: Number(document.getElementById("sp_k_alerta").value),
    potassio_critico: Number(document.getElementById("sp_k_crit").value),
    fosforo_alerta: Number(document.getElementById("sp_p").value),
    sodio_min: Number(document.getElementById("sp_na_min").value),
    sodio_max: Number(document.getElementById("sp_na_max").value),
    calcio_min: Number(document.getElementById("sp_ca_min").value),
    sodio_rotulo_solido_100g: Number(document.getElementById("sp_rot_sol").value),
    sodio_rotulo_liquido_100ml: Number(document.getElementById("sp_rot_liq").value),
  };
  try {
    const resp = await fetch("/api/setpoints", {
      method: "PUT",
      headers: { ...getHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await lerJsonSeguro(resp, "Erro ao salvar metas.");
    mostrarStatus("Metas salvas com sucesso neste perfil.", "ok");
    await carregarHistorico(true);
  } catch (err) {
    mostrarStatus(err.message || "Erro ao salvar metas.", "erro");
  }
}

// --- Gerenciar / apagar registros (isolado em Ajustes) ---
function renderGerenciar(d) {
  const regs = d?.registros || [];
  if (regs.length === 0) {
    gerenciarContainer.innerHTML = `<p class="muted" style="margin:0;">Nenhum exame salvo neste perfil.</p>`;
    return;
  }

  const linhas = regs
    .map((ex) => `
      <div class="manage-item">
        <div class="manage-info">
          <strong>${escapeHtml(limparNomeExame(ex.nome_exibicao))}</strong>
          <span>${escapeHtml(formatarValor(ex))} · ${formatarDataBr(ex.data_coleta)}</span>
        </div>
        <button type="button" class="btn-danger" data-del-id="${escapeHtml(ex.id)}">Excluir</button>
      </div>
    `)
    .join("");

  gerenciarContainer.innerHTML = `
    <div class="actions-stack">
      ${linhas}
      <button id="btnLimparTudo" type="button" class="btn-danger-full" style="margin-top:6px;">Apagar todo o histórico deste perfil</button>
    </div>
  `;

  gerenciarContainer.querySelectorAll("[data-del-id]").forEach((btn) => {
    btn.addEventListener("click", () => apagarExame(btn.dataset.delId));
  });
  document.getElementById("btnLimparTudo").addEventListener("click", limparTudo);
}

async function apagarExame(id) {
  if (!confirm("Excluir este exame salvo?")) return;
  try {
    const resp = await fetch(`/api/exames/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: getHeaders(),
    });
    if (!resp.ok) throw new Error("Não foi possível excluir o registro.");
    mostrarStatus("Registro excluído.", "ok");
    await carregarHistorico(true);
  } catch (err) {
    mostrarStatus(err.message || "Erro ao excluir.", "erro");
  }
}

async function limparTudo() {
  if (!confirm("Tem certeza que deseja apagar TODOS os exames salvos neste perfil?")) return;
  try {
    const resp = await fetch("/api/historico/limpar", {
      method: "DELETE",
      headers: getHeaders(),
    });
    if (!resp.ok) throw new Error("Não foi possível limpar o histórico.");
    mostrarStatus("Histórico deste perfil foi apagado.", "ok");
    await carregarHistorico(true);
  } catch (err) {
    mostrarStatus(err.message || "Erro ao limpar histórico.", "erro");
  }
}

// --- Inicialização ---
if (perfilSelect.value) carregarHistorico(true);