# Valida — controle de validade

Aplicativo web responsivo para controlar produtos por lote, organizar o estoque em dez setores e acompanhar vencimentos. O servidor Node.js mantém os dados em SQLite e os arquivos de imagem no disco do próprio servidor.

## Iniciar

Requisitos: Node.js 22.5 ou mais recente. No terminal, dentro desta pasta:

```powershell
npm install
node server.mjs
```

Abra [http://localhost:3000](http://localhost:3000). Na primeira visita, crie a conta de administrador. A senha precisa ter pelo menos 10 caracteres. Depois, crie os acessos dos funcionários em **Preferências → Usuários e acessos**.

O primeiro acesso não tem senha ou usuário padrão. Os registros ficam em `data/validade.sqlite` e as fotos em `storage/`; inclua ambas as pastas no backup do servidor.

## Publicar na internet com domínio próprio

O projeto já inclui Docker Compose e Caddy para executar o servidor continuamente, guardar os dados em disco persistente e ativar HTTPS automaticamente:

1. Tenha uma VPS Linux com Docker Compose e um domínio. Crie um registro DNS `A` para o subdomínio escolhido, apontando para o IP público da VPS.
2. Libere as portas **80 e 443** no firewall da VPS; a porta 3000 fica apenas interna.
3. Copie `.env.example` para `.env` e ajuste `DOMAIN` para o domínio exato, por exemplo `validade.seudominio.com.br`. Preencha também as credenciais de e-mail/push se for ativar esses canais.
4. Na pasta do projeto, execute `docker compose up -d --build`. Quando o DNS já estiver apontando para a VPS, o Caddy solicitará e renovará o certificado HTTPS.
5. Acesse `https://seu-dominio` e crie a conta de administrador.

O Compose mantém o banco e as imagens em `data/` e `storage/` e reinicia o servidor se ele parar. Rode apenas uma instância da aplicação para evitar relatórios diários duplicados. Não remova os volumes dessas pastas ao atualizar o código. Faça cópias de segurança regulares do banco e das fotos.

## Começar sem mensalidade na Railway

A Railway oferece um plano Free de US$ 0, com US$ 5 mensais de uso, um volume persistente de até 0,5 GB e um endereço `*.up.railway.app`. Serviços ociosos dormem e acordam quando recebem uma visita; o plano gratuito não inclui agendamento próprio. Isso permite um piloto com vários funcionários, mas não oferece garantia de execução pontual do resumo diário.

Para experimentar:

1. Coloque este projeto em um repositório GitHub privado e conecte esse repositório à Railway.
2. Crie um serviço Docker usando o `Dockerfile` deste projeto. Anexe **um volume em `/var/lib/valida`** e configure `PERSIST_DIR=/var/lib/valida` e `PORT=3000` no serviço. Assim, o SQLite e as fotos ficam dentro do volume mesmo quando o container dorme ou é atualizado.
3. Gere o domínio público da Railway e abra o endereço para criar o administrador e os usuários dos funcionários.
4. No GitHub, adicione a variável de repositório `VALIDA_URL` com o endereço público da Railway, sem a barra final. O arquivo `.github/workflows/wake-daily-summary.yml` tenta acordar o serviço todos os dias às 07:05 de Manaus; ao iniciar, o servidor gera o resumo das 07:00 que ficou pendente.

O acionamento do GitHub Actions pode atrasar ou ser descartado em períodos de carga, então essa solução gratuita não garante alertas exatamente às 07:00. Ela também não oferece cópias automáticas do banco. Exporte backups manuais com frequência e acompanhe o limite de 0,5 GB, especialmente se enviar muitas fotos. Os arquivos mantidos apenas em uma conta de teste da Railway podem ser removidos depois que os créditos do teste expirarem; confirme o plano e faça backup antes de guardar dados reais.

Para operação em que os avisos precisam sair no horário e os dados exigem recuperação garantida, use uma hospedagem sempre ativa com backups. O plano gratuito serve para validar o acesso compartilhado e o uso diário, com essas limitações.

## Operação

- Cada cadastro é um lote independente, inclusive para produtos com o mesmo nome e validades diferentes.
- O tema claro/escuro é alternado pelo botão no topo e a escolha fica salva neste navegador.
- Validades e alertas seguem o fuso `America/Manaus`. O resumo agendado roda no horário configurado (07:00 por padrão), mesmo sem navegador aberto, enquanto o processo Node estiver rodando.
- A aplicação deve rodar como um serviço Node persistente em um único processo. Não é uma hospedagem estática nem uma função serverless sob demanda: esses ambientes encerram o processo e impedem o agendamento. Use HTTPS na publicação externa; câmera e push dependem de contexto seguro nos navegadores móveis.
- O registro de perda de um lote vencido reduz o saldo e alimenta o relatório por período e setor.
- **Excel** baixa um arquivo SpreadsheetML `.xls` compatível com o Excel. **PDF** abre a janela de impressão do navegador; escolha “Salvar como PDF”.

## E-mail diário (opcional)

O envio usa a API do Resend. Copie `.env.example` para `.env` e configure `RESEND_API_KEY` e `EMAIL_FROM` com um remetente verificado no Resend. Informe o destinatário e habilite e-mail em **Preferências**. Configure `APP_URL` com a URL pública HTTPS para que as fotos apareçam nos e-mails; sem ela, o relatório ainda inclui todos os outros campos.

## Notificações push (opcional)

Instale as dependências com `npm install`, gere um par VAPID e copie as duas chaves para `.env`:

```powershell
npx web-push generate-vapid-keys
```

Preencha `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` e `VAPID_SUBJECT`. Reinicie o servidor, habilite **push** em Preferências e escolha **Ativar push neste dispositivo** em cada navegador/dispositivo que deve receber alertas. Push exige HTTPS e permissão do navegador.

## Dados e acesso

O primeiro usuário é administrador. Administradores podem gerenciar acessos e permissões. Para funcionários, é possível conceder consulta, cadastro, edição, exclusão e acesso aos relatórios; o servidor verifica essas permissões nas rotas de dados. Senhas são armazenadas com derivação criptográfica e nunca são guardadas em texto aberto.

O resumo interno do aplicativo não requer serviços externos. E-mail e push só enviam depois da configuração das respectivas credenciais. O banco e as fotos permanecem no disco do servidor; configure backups regulares antes do uso em produção.
