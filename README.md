# FalaAí — conta única para web e APK

Pacote pronto para publicar o FalaAí com **uma só conta**: a conta criada na
web funciona no APK, com o mesmo e-mail, senha, XP, moedas, estrelas,
perguntas já respondidas, voz (Luna/Léo), conversas e plano/onboarding.

**Nada aqui foi publicado nem nenhuma conta em serviço foi criada.** O Alex
escolheu primeiro o Render grátis para unificar (não quis usar o login da
Oba Rádios) e depois **mudou para o Railway** — ver **Plano C (escolhido:
Railway)** abaixo. O pacote foi atualizado em 2026-12-10 para a versão
v3.0 do app: o frontend (`public/index.html`, 318 KB) foi regenerado a
partir do HTML do APK v3.0 (onboarding estilo Oddi, Luna em tela cheia,
conversa igual ao vídeo, frases-armadilha, voz Luna/Léo, perguntas sempre
novas, estrelas) e o backend agora salva também estrelas, `answered`,
`voicePersona`, `bestCombo`, `talkDone` e `onboarding` — testado
localmente (ver “Correr localmente”).

> **Atenção, honesta, ao Railway:** o plano gratuito do Railway é por
> **créditos de teste** — quando os créditos acabam, o serviço para
> (e é preciso pôr créditos ou mudar de plano). **Sem Volume, o banco
> também se apaga** quando o serviço é recriado: por isso o passo do
> Volume (`DATA_DIR=/data`) no Plano C é obrigatório, não opcional.
> O Render grátis tinha o mesmo problema (disco efémero, apaga o
> `data/falaai.json` ao reiniciar) e ainda adormecia após inatividade —
> foi por isso que o Alex trocou para o Railway. Para contas que nunca
> se apaguem sem depender de créditos, usa o Plano A (Oba Rádios,
> PHP + SQLite, já preparado em `public/api.php`).

## A hospedagem que o Alex já tem

- **Oba Rádios** — site `oliveira2015.website.radio.br`
- **Hospedagem do site** na fatura **#9260 (R$ 4,99/mês)**
- Painel: **central.obaradios.com.br**
- É uma hospedagem gerenciada de site de rádio: provavelmente só site
  estático / painel próprio, **não um VPS com Node**. Por isso o plano
  principal abaixo usa **PHP** (o que quase toda a hospedagem partilhada
  tem) e o Node fica como alternativa.

## IA da Luna (Google Gemini) — ela responde livremente

Sem IA, a Luna só entende as respostas já programadas (conversa guiada,
armadilhas, quiz): se o Alex falar qualquer outra coisa, ela não sabe o
que responder. Com a IA ligada, quando a resposta foge do roteiro, o
frontend chama `POST /api/chat` e a Luna responde livremente, corrige a
pronúncia/gramática com carinho e continua a conversa — em voz alta e por
escrito, com a legenda ao vivo e o fluxo Ouvindo/Entendi/Respondendo.
Sem a chave configurada, o servidor devolve 503 e a Luna continua no
modo guiado, sem travar e sem silêncio.

**Como ligar (o Alex cria a chave — ninguém criou por ele):**
1. Entra em https://aistudio.google.com com a conta Google dele e clica
   em **“Get API key” → “Create API key”** (o plano gratuito do Google AI
   Studio chega para testar; se o uso crescer, o Google cobra por uso —
   o modelo `gemini-2.0-flash` é o mais barato/rápido).
2. Copia a chave (começa por `AIza...`). **Não manda a chave no chat nem
   a publica no GitHub** — ela fica só nas variáveis do Railway.
3. No Railway, abre o serviço **web → Variables → “+ New Variable”**,
   nome `GEMINI_API_KEY`, valor a chave, e clica em **Deploy** (o serviço
   reinicia sozinho com a chave).
4. Testa: `curl -s -X POST <url-do-railway>/api/chat -H 'Content-Type: application/json' -d '{"message":"Hi Luna, I am learning English","lang":"en"}'` — deve devolver `{"reply_pt":...,"reply_lang":...,"correction":...}`.
   Sem a chave, o mesmo comando devolve 503 com a mensagem em português.
5. Localmente, copia `.env.example` para `.env` e preenche
   `GEMINI_API_KEY=` (o `.env` nunca vai para o GitHub — está no
   `.gitignore`).

Detalhes técnicos: `POST /api/chat {message, lang, history?, userName?, heavy?}`
não exige login; limita a mensagem a 500 caracteres, o histórico às
últimas 8 trocas e 20 chamadas por minuto por IP. O prompt do sistema
está em `server.js` (`lunaSystemPrompt`): Luna, coruja professora,
responde na língua praticada + português, corrige com carinho, elogia,
resposta curta (1 a 3 frases), palavrão só no modo pesado. A chave é
enviada ao Google no cabeçalho `x-goog-api-key` e **nunca** aparece em
log, ficheiro ou resposta do servidor.

## Antes de subir: confirmar no painel (central.obaradios.com.br)

Entra no painel e confirma estes 4 pontos — sem credenciais não dá para
confirmar por aqui, e o plano certo depende deles:

1. **Acesso aos ficheiros:** há FTP/SFTP ou Gestor de Ficheiros? Anota o
   servidor FTP, o utilizador e a pasta do site (normalmente
   `public_html/` — o domínio é `oliveira2015.website.radio.br`).
2. **PHP:** o painel mostra a versão do PHP? Precisa de **PHP 7.4 ou mais
   recente** (com PDO; o SQLite vem incluído na maioria das hospedagens).
3. **MySQL (opcional):** há “Bases de dados MySQL” no painel? Se houver,
   podes usar MySQL; se não houver, **não faz falta** — o backend usa
   SQLite sozinho (ver Plano A).
4. **Node.js:** há “Node.js” / “Setup Node.js App” no painel? Se houver,
   o Plano C (Node) também funciona lá. Se não houver, usa o Plano A.

> Se o painel não tiver **nem PHP nem Node**, cai no **Plano B**: o site
> fica na Oba Rádios e só o backend fica num host gratuito externo.

## Plano A (recomendado) — tudo na Oba Rádios, PHP + SQLite

O site e as contas ficam no mesmo lugar, na hospedagem que o Alex já paga.
Não precisa de criar base de dados nenhuma.

1. No painel, abre o Gestor de Ficheiros (ou liga por FTP) e entra na pasta
   do site (`public_html/`).
2. Cria uma pasta `falaai/` dentro dela.
3. Faz upload destes 3 ficheiros para `public_html/falaai/`:
   - `public/index.html`
   - `public/api.php`
   - `public/.htaccess` (ficheiro oculto — no Gestor de Ficheiros, ativa
     “mostrar ficheiros ocultos”; por FTP, envia-o na mesma).
4. Abre no navegador: `https://oliveira2015.website.radio.br/falaai/`
   - A página abre e o cadastro já grava no servidor.
5. Testa a API (troca o domínio pelo teu, se a pasta for outra):
   ```bash
   curl -s -X POST https://oliveira2015.website.radio.br/falaai/api/register \
     -H 'Content-Type: application/json' \
     -d '{"name":"Alex Teste","email":"alex@teste.com","password":"Senha1234"}'
   # deve devolver {"token":"...","user":{...},"progress":{...}}
   curl -s https://oliveira2015.website.radio.br/falaai/api/ranking
   ```
   Se der erro 500, vê “Se der erro” abaixo.
6. **Com MySQL (opcional):** no painel, cria a base de dados e o utilizador,
   importa o `schema.sql`, copia `public/config.php.example` para
   `public/config.php` NA HOSPEDAGEM, preenche os 4 dados e faz upload.
   Sem `config.php`, o backend usa SQLite sozinho.

**O que fica guardado:** `falaai/data/falaai.sqlite` (criado sozinho na
primeira conta; o `.htaccess` bloqueia o acesso direto a ele pelo
navegador). Garante que a pasta `falaai/` tem permissão de escrita.
**Faz backup desse ficheiro de vez em quando: é nele que estão todas as
contas.**

## Plano B — site na Oba Rádios + backend gratuito externo

Se o painel não tiver PHP:

1. Sobe só o `public/index.html` para `public_html/falaai/` na Oba Rádios.
2. Publica o backend Node (pasta `server.js` + `package.json`) num host
   gratuito — Render ou Railway (ver Plano C).
3. No `public/index.html` que subiste, o frontend chama `/api/*` na mesma
   origem; para apontar para o backend externo, edita no início do
   ficheiro a linha `var API_BASE = ...` para
   `var API_BASE = "<url-do-railway>";` (a URL que o Railway gerar) e
   volta a subir o ficheiro.
4. O backend externo precisa de permitir o teu domínio — o `server.js`
   atual não restringe origem (CORS aberto para este uso de teste); se
   apertares isso depois, adiciona o cabeçalho `Access-Control-Allow-Origin`
   com o domínio da rádio.

## Plano C — tudo num host gratuito externo (Node) — ESCOLHIDO pelo Alex

**Render (gratuito) — passo a passo para o Alex autorizar:**
1. **Conta Render gratuita:** entra em https://render.com e cria a conta
   com o Google dele (ou e-mail + senha). Ninguém criou conta por ele.
2. **GitHub:** o Render publica a partir de um repositório GitHub. É
   preciso subir esta pasta `falaai-server/` para um repositório (ex.:
   `radiooliveira2015/falai-server`) na conta GitHub do Alex e ligar o
   GitHub ao Render (“Account Settings” → “GitHub”). Sem o repositório,
   o Render não tem de onde puxar o código.
3. No Render: **“New +” → “Web Service” → escolhe o repositório.**
   O `render.yaml` já define tudo: nome `falai-server`, plano `free`,
   arranque `node server.js` (o Render pode perguntar o nome do serviço
   e a região — aceita os padrões).
4. **A URL fica `https://falai-server.onrender.com`** (ou outro nome, se
   `falai-server` já estiver ocupado — o Render avisa na hora e sugere
   outro; a URL final é a que aparece no painel do serviço).
5. Testa a URL no navegador: `https://falai-server.onrender.com/health`
   deve devolver `{"ok":true}`, e a página abre em
   `https://falai-server.onrender.com/` com cadastro e login.
6. **Só depois** de a URL responder, aponta o APK para ela (ver “Plano
   exato para o APK” abaixo) e gera o APK novo com a mesma chave de
   lançamento da v2.8/v2.9/v3.0.

**Railway (ESCOLHIDO pelo Alex — créditos de teste, com disco duradouro
se tiver Volume): passo a passo para o Alex autorizar:**
1. **Conta Railway:** entra em https://railway.app e cria a conta com o
   Google ou o GitHub dele. Ninguém criou conta por ele. O plano
   gratuito é por **créditos de teste** (o Railway mostra o saldo em
   “Usage”); quando acabarem, o serviço para até pôr créditos.
2. **GitHub:** o Railway publica a partir de um repositório GitHub. É
   preciso subir esta pasta `falaai-server/` para um repositório (ex.:
   `radiooliveira2015/falai-server`) na conta GitHub do Alex e ligar o
   GitHub ao Railway. Sem o repositório, o Railway não tem de onde
   puxar o código.
3. No Railway: **“New Project” → “Deploy from GitHub repo” → escolhe o
   repositório.** O `railway.json` já define tudo: build com Nixpacks,
   arranque `node server.js` e health check em `/health` (o `Procfile`
   — `web: node server.js` — fica como alternativa).
4. **Volume (obrigatório — sem ele o banco apaga-se):** no serviço,
   abre a aba **“Volumes” → “Add Volume”**, ponto de montagem **`/data`**.
   Depois, em **“Variables”**, adiciona **`DATA_DIR=/data`**. O
   `server.js` já lê `DATA_DIR` (com fallback para `./data` quando a
   variável não existe) e grava o banco em `$DATA_DIR/falaai.json` —
   com o Volume, o ficheiro sobrevive a reinícios e a novos deploys.
5. **Domínio:** em **“Settings” → “Networking” → “Generate Domain”**.
   A URL fica parecida com `https://falai-server-production.up.railway.app`
   (o nome exato é o que o Railway gerar — **ainda não existe**; a URL
   final é a que aparece no painel do serviço). Não há URL fixa para
   adivinhar: só depois de gerar o domínio é que se sabe a URL.
6. Testa a URL no navegador: `<url-do-railway>/health` deve devolver
   `{"ok":true}`, e a página abre em `<url-do-railway>/` com cadastro
   e login.
7. **Só depois** de a URL responder, aponta o APK para ela (ver “Plano
   exato para o APK” abaixo) e gera o APK novo com a mesma chave de
   lançamento da v2.8/v2.9/v3.0/v3.1.

> **Atenção ao Railway gratuito:** são **créditos de teste** — o serviço
> para quando acabarem. E **sem o Volume em `/data` + `DATA_DIR=/data`,
> o banco apaga-se** ao recriar o serviço. Com Volume e créditos, as
> contas duram; sem créditos, nem o Volume salva. Para contas que
> nunca dependam de créditos, usa o Plano A (Oba Rádios).

## Correr localmente (teste)

```bash
cd falaai-server
node server.js          # abre http://localhost:3000
# ou o teste automático (cria conta, login, progresso, ranking):
./test-local.sh
```

Teste local feito em 2026-12-10: **passou tudo** — registo (201, token),
login errado (401), guardar progresso (XP 100, moedas 50, nível B1,
idioma es), ler de volta com `/api/me` (os mesmos valores), ranking e
frontend servido (HTTP 200, 324689 bytes). Teste extra da v3.0, também
em 2026-12-10: guardar e ler de volta XP 250, moedas 120, estrelas
3/2/1 (total 6 no ranking), pergunta respondida, voz `leo`, melhor
combo 7, 2 conversas e onboarding (tom pesado, 15 min/dia, 13 semanas)
— tudo voltou igual em `/api/me`. Ver `test-local.sh`.

O backend **PHP não foi executado nesta máquina** (não há PHP aqui) —
foi revisto linha a linha, usa a mesma API do Node, mas **testa-o na
hospedagem com os comandos do Plano A, passo 5, antes de apontar o APK**.

## Como funciona

- **Backend Node** (`server.js`, zero dependências): `POST /api/register`,
  `/api/login`, `/api/logout`, `GET /api/me`, `POST /api/progress`,
  `GET /api/ranking`, `GET /health` e `POST /api/chat` (IA da Luna via
  Gemini — ver “IA da Luna (Google Gemini)” acima). Senha com
  `scrypt` + salt; token de sessão aleatório (30 dias); banco JSON em
  `data/falaai.json` com escrita atómica.
- **Backend PHP** (`public/api.php`): a mesma API, senha com
  `password_hash()` (bcrypt); MySQL se houver `config.php`/variáveis de
  ambiente, senão SQLite (`data/falaai.sqlite`, tabelas criadas sozinhas).
- **Frontend** (`public/index.html`, gerado por `patch-frontend.py` a partir
  do HTML do APK v3.0 — a exportação do protótipo está desatualizada):
  quando servido por http/https, o login, o registo e o progresso chamam
  `/api/*` e o token fica em `localStorage` (`falai_token`); o progresso
  é guardado no servidor sempre que `saveProgressLocal()` corre (cada
  ganho de XP, estrela, pergunta respondida, troca de idioma ou de voz).
  Sem servidor (`file://`), mantém o modo original (conta só neste
  aparelho). Mantém 4 idiomas, quiz com perguntas sempre novas, lição
  “No café”, frases-armadilha, jogo, alfabeto, Luna flutuante e em tela
  cheia, conversa igual ao vídeo, onboarding estilo Oddi, voz Luna/Léo,
  parabéns nos acertos e palavrões com o toggle “Luna sem filtro”.
- Para regenerar o frontend depois de uma nova exportação do protótipo:
  `python3 patch-frontend.py`.

## Plano exato para o próximo APK (conta única web + APK)

1. Publica primeiro o backend pelo Plano C (Railway) e confirma que
   `<url-do-railway>/health` devolve `{"ok":true}` e que o registo
   devolve um token.
2. No projeto Android (`~/workspace/falaai-android/`), muda o `MainActivity`
   para carregar a URL publicada em vez do ficheiro local:
   `webView.loadUrl("<url-do-railway>/")`
   (a URL final que o Railway gerar em “Settings” → “Networking”).
3. Mantém tudo o que a v3.1 já tem: pedido de `RECORD_AUDIO` ao abrir, a
   ponte nativa `window.AndroidSpeech` (SpeechRecognizer) para o microfone
   e `window.AndroidTTS` para a voz — o frontend continua a usá-las quando
   existem —, o ícone da Luna, o onboarding estilo Oddi e a conversa
   igual ao vídeo.
4. Gera a próxima versão (v3.2, `versionCode 23`), **com a mesma chave de
   lançamento da v2.8/v2.9/v3.0/v3.1** (o keystore em
   `~/workspace/falaai-android/falaai-release.keystore`) para atualizar
   por cima da v3.1 sem desinstalar, e gera o APK universal com bundletool
   como na v2.9/v3.0/v3.1. Verifica com `aapt2 dump badging`
   (`sdkVersion 21`, `targetSdkVersion 36`), `apksigner verify` e
   `zipalign -c -P 16`.
5. **O APK novo precisa de internet** para abrir a versão online (a v3.0
   funcionava offline com o HTML local). Sem internet, mostra uma mensagem
   a avisar — não inventar modo offline com contas locais, senão volta a
   haver duas contas diferentes.
6. Testa no telemóvel do Alex: cria a conta **na web**, entra **no APK**
   com o mesmo e-mail e senha, ganha XP no APK e confirma que o XP, as
   moedas, as estrelas e as perguntas respondidas aparecem na web — aí
   sim é a mesma conta.

## Se der erro

- **500 ao registar (Plano A):** o PHP pode não ter PDO/SQLite ou a pasta
  não tem permissão de escrita. No painel, confirma a versão do PHP e
  dá permissão de escrita à pasta `data/` (ou à pasta `falaai/`).
- **404 em /api/register:** o `.htaccess` não foi enviado ou o Apache não
  tem `mod_rewrite`. Confirma que o `.htaccess` está na mesma pasta do
  `api.php` e que o ficheiro não foi renomeado pelo upload.
- **A conta entra na web mas não no APK:** confirma que o APK v1.5 carrega
  a mesma URL do passo 2 e que não ficou nenhum HTML local antigo dentro
  dele (`assets/index.html` tem de deixar de ser usado).

## Limitações honestas

- Ainda **não há recuperação de senha por e-mail** (o botão “esqueci a
  senha” explica isso no app). Quem esquecer a senha precisa de criar
  outra conta — ou pedir ao Alex para apagar a conta antiga no banco.
- O ranking no app ainda mistura utilizadores de demonstração com o
  utilizador real; o endpoint `/api/ranking` já devolve só contas reais.
- No Railway gratuito as contas só duram com Volume em `/data` +
  `DATA_DIR=/data` **e** créditos de teste por gastar; sem créditos o
  serviço para. No plano gratuito do Render o banco apaga-se ao reiniciar
  (ver Plano C).
