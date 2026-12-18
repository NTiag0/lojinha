# Publicar a Lojinha no Render

## Publicação no Cloudflare Workers

A versão do Cloudflare usa `cloudflare/worker.js` e `wrangler.jsonc`. O banco Neon mantém os registros no esquema `lojinha`. Os arquivos da interface são publicados como Static Assets.

Instale as dependências com `npm ci`, conecte sua conta com `npx wrangler login` e publique com `npm run deploy:cloudflare`. O arquivo de configuração identifica a conta, o Worker, o Hyperdrive e o cache KV de imagens. Esses identificadores são públicos. As credenciais devem ser configuradas como segredos com `wrangler secret bulk`, usando um arquivo privado fora do Git.

Os segredos exigidos são `LOJINHA_DATABASE_URL`, `LOJINHA_ADMIN_PASSWORD_HASH` e `LOJINHA_PASSWORD_BCRYPT`. O primeiro aponta para o mesmo banco do Hyperdrive. O segundo mantém a identificação das credenciais usadas para revogar sessões. O terceiro contém um hash bcrypt com custo 12, validado no PostgreSQL por `pgcrypto`. O usuário é configurado em `LOJINHA_ADMIN_USER`.

Antes da primeira publicação, valide `cloudflare/migrations.sql` em uma branch de teste do Neon e aplique-o ao banco de destino. As funções adicionadas validam e restauram backups dentro da mesma transação. As tabelas de negócio existentes são reutilizadas. Mantenha o cache de consultas do Hyperdrive desativado para evitar consultas de autenticação ou de estoque desatualizadas.

As fotos originais permanecem nos registros do Neon. O KV contém cópias identificadas pelo hash dos bytes da imagem. A resposta de consulta dos produtos inclui os endereços protegidos dessas imagens. A interface reconstitui o backup completo com as fotos no navegador. Vendas, pagamentos, estoque e restauração usam transações com a mesma trava de negócio da versão Python.

Os testes de negócio da versão Cloudflare são executados por `npm test`. Antes de mudar o banco de destino, valide também pela API a entrada, saída, consultas sem sessão, vendas, estornos, recebimentos, fotos e restauração na branch de teste. A versão publicada só deve ser considerada validada após testar as operações no próprio Worker e comparar a contagem e a assinatura dos registros do banco original.

O plano gratuito possui cotas de requisições, consultas ao banco, operações KV e processamento por requisição. Backups e restaurações grandes exigem mais processamento. Confira o uso e os erros em Workers e Pages no painel do Cloudflare. A publicação usa `workers.dev`; um endereço `onrender.com` pertence à hospedagem Render.

Para uma prévia local com Hyperdrive, configure a variável privada `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` com a conexão da branch de teste antes de executar `npm run dev:cloudflare`. Configure os segredos da prévia em `.dev.vars`. Esses valores ficam fora do Git.

## Publicação Python no Render

A aplicação pode rodar online sem depender do computador. O modo local continua disponível e seus dados locais não são enviados ao GitHub.

## Configuração pronta

`render.yaml` define um serviço Python gratuito, com uma única instância e verificação de saúde em `/healthz`. O serviço usa um banco PostgreSQL externo, como o Neon Free. O app pode hibernar após um período sem acesso, e o primeiro acesso seguinte pode demorar. Confira as cotas de uso dos planos gratuitos.

O serviço usa `PORT` e aceita conexões no endereço de hospedagem. A origem pública é lida de `RENDER_EXTERNAL_HOSTNAME`; para domínio próprio, configure `LOJINHA_PUBLIC_URL` com a origem HTTPS exata, por exemplo `https://loja.exemplo.com`.

## Acesso protegido

O modo de publicação exige usuário e hash da senha antes de iniciar. Não há cadastro público. Cada sessão expira após 12 horas. A aplicação usa cookies protegidos, limite de tentativas de entrada e bloqueio de requisições de outros sites. A troca do hash da senha revoga as sessões anteriores.

Execute `python tools/prepare_access.py` para gerar o acesso inicial. O script cria:

- `data/acesso-online.txt`: usuário e senha para o responsável.
- `data/render-access.json`: valores privados para configurar o serviço no Render. Contém o usuário e somente o hash da senha.

Esses arquivos ficam fora do Git. Nenhuma senha ou banco de dados deve ser enviado ao repositório.

No Render, configure `LOJINHA_ADMIN_USER` e `LOJINHA_ADMIN_PASSWORD_HASH` com os valores do arquivo privado. Configure `LOJINHA_DATABASE_URL` com a conexão PostgreSQL do projeto Neon e `LOJINHA_REQUIRE_POSTGRES=1`. Mantenha a conexão e o hash nos segredos do serviço. A URL pública só será confirmada após o serviço terminar a implantação e passar na verificação de saúde.

## Dados

Na hospedagem, o banco PostgreSQL mantém os cadastros, fotos, configurações e sessões entre reinícios e atualizações. O banco online é independente do SQLite local. A aplicação online se recusa a iniciar se a conexão com o banco não for configurada, para evitar gravações em um disco temporário.

Depois de entrar na aplicação online, um backup local pode ser restaurado pela área Cópias de Segurança. A publicação inicial não envia automaticamente os dados locais. Sessões e credenciais não estão incluídas nos backups de negócio.

## Atualizações

O código fica no repositório da aplicação no GitHub. Os dados e credenciais permanecem fora do repositório, inclusive se ele estiver público. Com implantação automática ativa, os envios para a branch configurada iniciam novas implantações. Mantenha a mesma conexão PostgreSQL para preservar os dados entre versões.

O modelo atual foi preparado para um responsável e uma única instância. Para acesso individual de vários usuários, será necessário implementar contas e permissões.

## Verificar antes de publicar

`python -m unittest discover -s tests -v`

`node --test tests/branding.test.mjs`

Os testes incluem bloqueio de leitura e gravação sem login, entrada e saída, expiração, limitação de tentativas, revogação de sessões após troca da senha, proteção de origem, preservação dos dados e ausência de credenciais nos backups.
