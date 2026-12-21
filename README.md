# RenalCheck AI

PWA com FastAPI e Google Gemini que criei para apoiar pacientes renais crônicos (Estágio V / hemodiálise) na leitura de exames em PDF e na consulta rápida de alimentos e rótulos.

## O que o app faz
- Cruza foto de alimento ou rótulo com os exames salvos (Potássio, Fósforo, Sódio, Ureia e Ca × P).
- Lê PDFs e fotos de exames em fila (envio múltiplo) e separa alertas de exames e de alimentos.
- Perfis locais via localStorage, metas ajustáveis e acessibilidade (ajuste de letra e leitura em voz até 1.6x).
- Retry e fallback automático entre modelos Gemini para lidar com 503 temporário.

## Como rodar
1. Clonar e entrar na pasta:
   git clone [https://github.com/guilhermeTome-prog/renalCheck-AI.git](https://github.com/guilhermeTome-prog/renalCheck-AI.git)
   cd renalCheck-AI
2. Criar e ativar o ambiente virtual:
   python -m venv venv
   .\venv\Scripts\Activate.ps1
3. Instalar dependências:
   pip install -r requirements.txt
4. Configurar o .env a partir do .env.example (coloque sua GEMINI_API_KEY e GEMINI_MODEL=gemini-3.6-flash; nunca suba o .env).
5. Subir o servidor:
   uvicorn backend.main:app --reload --port 8000
   Acesse [http://127.0.0.1:8000](http://127.0.0.1:8000).

## Aviso
Ferramenta de apoio educativo — não substitui nefrologista ou nutricionista. Em sintomas graves, ligue SAMU 192.