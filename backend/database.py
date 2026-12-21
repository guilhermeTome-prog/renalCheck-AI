import sqlite3
from pathlib import Path

DB_PATH = Path(__file__).resolve().parent.parent / "renalcheck.db"


def get_connection():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    conn = get_connection()
    cur = conn.cursor()

    # Tabela de Setpoints de Controle (limites por porção do alimento)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS setpoints (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            sodio_max_mg REAL NOT NULL,
            potassio_max_mg REAL NOT NULL,
            fosforo_max_mg REAL NOT NULL,
            proteina_max_g REAL NOT NULL
        )
    """)

    cur.execute("""
        INSERT OR IGNORE INTO setpoints (id, sodio_max_mg, potassio_max_mg, fosforo_max_mg, proteina_max_g)
        VALUES (1, 140.0, 200.0, 100.0, 15.0)
    """)

    # Histórico de Inspeções de Rótulos
    cur.execute("""
        CREATE TABLE IF NOT EXISTS historico_rotulos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            produto TEXT,
            status TEXT,
            sodio_mg REAL,
            potassio_mg REAL,
            fosforo_mg REAL,
            proteina_g REAL,
            aditivos_detectados TEXT,
            resumo_voz TEXT,
            criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    """)

    # Histórico de Exames Laboratoriais
    cur.execute("""
        CREATE TABLE IF NOT EXISTS historico_exames (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            data_exame TEXT,
            creatinina REAL,
            ureia REAL,
            potassio_serico REAL,
            fosforo_serico REAL,
            sodio_serico REAL,
            observacao TEXT,
            criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    """)

    conn.commit()
    conn.close()