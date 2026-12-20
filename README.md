# Dias Photographer

Site de entrega de fotos: lista de projetos → galeria → download em qualidade
original. O cliente escolhe as fotos que quer editadas, gera um link e te manda;
no link você salva tudo no iPhone já dentro de um álbum com o nome do projeto.

```
index.html     lista de projetos
projeto.html   galeria · baixar uma / todas (.zip) · escolher para edição
editar.html    só as fotos escolhidas · "Salvar em álbum no iPhone"
config.js      endereço do bucket e nome do Atalho
data/          lista de projetos (gerada pelo script, não edite à mão)
scripts/add-project.mjs   processa um projeto novo
```

O site é estático (HTML/CSS/JS puro, sem build). As fotos **não** ficam no
GitHub: ficam no **Cloudflare R2**, que não cobra pela banda de download.

## Onde ficam as fotos

Para cada projeto, no bucket:

```
<slug>/original/DSC_0001.jpg   ← o arquivo da câmera, intocado (é o que baixa)
<slug>/thumb/DSC_0001.webp     ← 800px, para a grade
<slug>/preview/DSC_0001.webp   ← 2400px, para a tela cheia
<slug>/<slug>.zip              ← todos os originais, para "Baixar todas"
```

O original nunca é recomprimido: quem baixa recebe o mesmo arquivo que saiu da câmera.

---

## Configuração (uma vez só)

### 1. Cloudflare R2
1. Crie uma conta em cloudflare.com → **R2** → *Create bucket* (ex.: `dias-foto`).
2. Bucket → **Settings → Public access**: ligue o domínio `r2.dev` ou, melhor,
   conecte um domínio seu (ex.: `fotos.seudominio.com`).
3. Bucket → **Settings → CORS policy**: cole o conteúdo de `docs/r2-cors.json`
   (necessário para os downloads com o nome original e para o iPhone).
4. R2 → **Manage API tokens** → *Create API token* com permissão
   *Object Read & Write* nesse bucket. Guarde o *Access Key ID*, o
   *Secret Access Key* e o *Account ID*.

### 2. Site
1. Em `config.js`, troque `photosBase` pelo endereço público do bucket.
2. Publique o repositório no **Cloudflare Pages** (Workers & Pages → Create →
   Pages → conectar ao GitHub; sem comando de build, pasta de saída `/`).
   GitHub Pages também funciona.

### 3. Segredos no GitHub (para eu processar projetos por você)
Repositório → **Settings → Secrets and variables → Actions** → *New repository secret*:
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`.

---

## Adicionar um projeto novo

### Passo 1 — subir os originais (o único passo pesado)

**Pelo celular (tudo em um):** abra `…/enviar.html` (página escondida, sem link no site),
preencha as chaves do R2 uma vez, digite o nome do projeto, a data, escolha a capa e as fotos.
Depois toque em **Publicar no site**: a cada 15 minutos o GitHub confere os pedidos e publica
sozinho (workflow *Publicar projetos enviados*). O status aparece na própria página.
O arquivo vai exatamente como está (sem compressão) e no fim a página confere
se o tamanho de cada foto no R2 é igual ao do celular. Pode enviar em lotes:
o que já foi enviado inteiro é pulado.

**Pelo computador:**
700 fotos são vários GB, então elas vão direto do seu computador para o R2.
O jeito mais rápido é o **rclone** (envia muitas fotos em paralelo):

```bash
# uma vez: brew install rclone && rclone config
#   (tipo "s3", provider "Cloudflare", cole as chaves; nome do remoto: r2)
rclone copy ~/Fotos/aniversario-ana r2:dias-foto/aniversario-da-ana/original \
  --transfers 16 --progress
```

Prefere arrastar e soltar? O **Cyberduck** (grátis, Mac/Windows) conecta no R2
com as mesmas chaves. Envie as fotos para a pasta `<slug>/original/`.

Use JPEG (ou PNG/TIFF). RAW e HEIC não são processados — exporte em JPEG
na maior qualidade antes.

### Passo 2 — processar e publicar
Me avise: *"subi o projeto **Aniversário da Ana**, pasta `aniversario-da-ana`,
data 14/12/2026"*. Eu rodo o workflow **Adicionar projeto**, que gera as
miniaturas e o zip e publica no site.

Você mesmo também pode: GitHub → **Actions → Adicionar projeto → Run workflow**.

### Alternativa tudo-em-um no seu computador
Com Node 22 instalado, crie um arquivo `.env` com as 4 variáveis `R2_*` e rode:

```bash
npm install
npm run add -- --title "Aniversário da Ana" --date 2026-12-14 --source ~/Fotos/aniversario-ana
```

Isso envia os originais, gera tudo e atualiza `data/`; depois é só dar commit/push.
Opções: `--slug`, `--cover DSC_0123.jpg`, `--no-zip`.

---

## Atalho do iPhone (álbum automático)

Um site não consegue criar álbuns na Galeria; o app **Atalhos** consegue.
O botão *"Salvar em álbum no iPhone"* copia o nome do projeto + os links
originais e abre o atalho **Dias Photographer**. Monte-o uma vez no app Atalhos:

1. **Obter Área de Transferência**
2. **Dividir Texto** → por *Novas Linhas* → *Definir Variável* `Linhas`
3. **Obter Item da Lista** → *Primeiro Item* de `Linhas` → *Definir Variável* `Álbum`
4. **Contar** → *Itens* em `Linhas` → *Definir Variável* `Total`
5. **Obter Item da Lista** → *Itens no Intervalo* de `2` até `Total`, de `Linhas`
6. **Repetir com Cada** item:
   - **Obter Conteúdo do URL** (Item da Repetição)
7. **Fim da Repetição**
8. **Criar Álbum de Fotos** → nome `Álbum`, fotos = *Resultados da Repetição*

O nome do atalho tem que ser exatamente `Dias Photographer` (ou mude
`shortcutName` em `config.js`).

---

## Custos (Cloudflare R2)
- 10 GB grátis; depois ~US$ 0,015 por GB/mês (100 GB ≈ US$ 1,50/mês).
- Downloads (banda) não são cobrados.
- O zip dobra o espaço do projeto. Para economizar, processe com `--no-zip`
  (o botão "Baixar todas" some).

## Testar localmente
```bash
npm run dev   # http://localhost:8080
```
