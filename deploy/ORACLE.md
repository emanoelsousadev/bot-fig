# Bot 24/7 de graça na Oracle Cloud

Passo a passo para colocar o bot de figurinhas num servidor gratuito da Oracle Cloud
("Always Free"), rodando 24 horas sem precisar do PC ligado.

> **Antes de tudo:** o servidor baixa o código do GitHub. Faça commit e push das suas
> mudanças (figurinha com som etc.), senão ele vai rodar a versão antiga.
>
> ```bash
> git add -A
> git commit -m "Figurinha com som e deploy na Oracle"
> git push
> ```
>
> A sessão do WhatsApp (`sessao_auth/`) **não** vai para o GitHub (está no `.gitignore`),
> e nunca deve ir.

---

## 1. Criar a conta

1. Acesse <https://www.oracle.com/cloud/free/> e clique em **Start for free**.
2. Preencha os dados. Ela pede **cartão de crédito só para verificação**; contas Always
   Free não são cobradas enquanto você usa só recursos gratuitos.
3. Em **Home Region**, escolha **Brazil East (Sao Paulo)**.
   ⚠️ A região **não pode ser trocada depois**, e as máquinas gratuitas só podem ser
   criadas nela.
4. A ativação pode levar de alguns minutos a algumas horas (chega um e-mail).

### Sobre máquinas ociosas (leia!)

Pela documentação da Oracle, máquinas **Always Free** que ficam muito tempo quase paradas
(uso de CPU, rede e memória abaixo de ~20% por 7 dias) podem ser **desligadas e
recuperadas** pela Oracle. O bot passa a maior parte do tempo esperando mensagem, então
corre esse risco.

A saída mais comum é **converter a conta para "Pay As You Go"** (menu ☰ > *Billing &
Cost Management* > *Upgrade and Manage Payment*). Os recursos gratuitos continuam
gratuitos e a regra de ociosidade deixa de valer. A diferença é que, se você criar algo
**fora** do gratuito, aí sim é cobrado. Se fizer isso:

- crie um **orçamento com alerta** (☰ > *Billing* > *Budgets*), por exemplo de R$ 1;
- só crie recursos marcados como **Always Free Eligible**.

Se preferir não converter, dá para usar só o Always Free; apenas fique de olho se a
máquina sumir (aí é criar de novo e rodar o script outra vez).

---

## 2. Criar a máquina (instância)

1. No painel, abra ☰ > **Compute** > **Instances** > **Create instance**.
2. **Name:** `bot-figurinhas`.
3. **Image and shape** > **Edit**:
   - **Image:** *Change image* > **Canonical Ubuntu** > **24.04** (a versão normal, não a
     "Minimal").
   - **Shape:** *Change shape* > **Ampere** > **VM.Standard.A1.Flex**, com
     **1 OCPU e 6 GB de memória**. Sobra para o bot, e máquinas menores costumam ter mais
     disponibilidade.
4. **Networking:** deixe criar uma rede nova (VCN) e marque **Assign a public IPv4
   address**.
5. **Add SSH keys:** escolha **Generate a key pair for me** e clique em
   **Save private key**. Guarde esse arquivo (`ssh-key-....key`); sem ele você não entra
   na máquina.
6. **Boot volume:** pode deixar o padrão (~47 GB, dentro do gratuito).
7. Clique em **Create**. Quando ficar **Running**, copie o **Public IP address**.

**Deu "Out of capacity"?** É falta de máquina disponível no momento. Tente outro
*Availability Domain* (se houver), tente de novo mais tarde, ou reduza para 1 OCPU / 6 GB
(se já não estiver).

> Não é preciso abrir nenhuma porta: o bot só faz conexões **de saída** (para o WhatsApp),
> e o conversor Java só escuta dentro da própria máquina.

---

## 3. Entrar na máquina pelo PC (SSH)

No PowerShell do Windows, primeiro proteja a chave (o SSH recusa chaves que outros
usuários podem ler). Troque o caminho pelo do seu arquivo:

```powershell
icacls "C:\Users\SEU_USUARIO\Downloads\ssh-key-2026-12-01.key" /inheritance:r
icacls "C:\Users\SEU_USUARIO\Downloads\ssh-key-2026-12-01.key" /grant:r "$($env:USERNAME):(R)"
```

Depois conecte (troque o IP):

```powershell
ssh -i "C:\Users\SEU_USUARIO\Downloads\ssh-key-2026-12-01.key" ubuntu@IP_DA_MAQUINA
```

Na primeira vez ele pergunta se confia na máquina: digite `yes`.

---

## 4. Instalar o bot

Já dentro da máquina (o terminal mostra `ubuntu@bot-figurinhas`):

```bash
git clone https://github.com/emanoelsousadev/bot-fig.git
cd bot-fig
bash deploy/instalar-servidor.sh
```

O script instala Node, Java e ffmpeg, compila o conversor, instala as dependências e cria
três serviços:

| Serviço | O que faz |
|---|---|
| `bot-fig-conversor` | Servidor Java que converte mídia em figurinha |
| `bot-fig-whatsapp` | O bot conectado ao WhatsApp |
| `bot-fig-limpeza` | Todo dia apaga mídias recebidas com mais de 7 dias (para o disco não encher) |

Os dois primeiros **iniciam sozinhos** quando a máquina liga e **reiniciam sozinhos** se
caírem.

---

## 5. Conectar o WhatsApp

1. ⚠️ **Desligue o bot do seu PC** (Ctrl+C no terminal dele) e o servidor Java do
   IntelliJ. Se o bot rodar em dois lugares com a mesma conta, um derruba o outro
   (erro 440) sem parar.
2. Na máquina, veja o QR code:

   ```bash
   journalctl -u bot-fig-whatsapp -f -o cat
   ```

3. No celular do bot: **Aparelhos conectados** > **Conectar um aparelho** e escaneie.
   Se o QR ficar cortado ou "quebrado", aumente a janela do terminal (ou diminua a fonte)
   e espere o próximo QR, que aparece a cada ~20 s.
4. Quando aparecer `Conectado ao WhatsApp com sucesso!`, aperte **Ctrl+C**. Isso só fecha
   a visualização; o bot continua rodando.
5. No celular, em **Aparelhos conectados**, remova o aparelho antigo (o do PC), se ele
   ainda aparecer.

Pronto: pode fechar o PowerShell e desligar o PC. Mande uma foto para o bot para testar.

---

## Dia a dia

Rode estes comandos depois de entrar pelo SSH (passo 3):

| Para… | Comando |
|---|---|
| Ver se está rodando | `systemctl status bot-fig-whatsapp bot-fig-conversor` |
| Ver o bot ao vivo | `journalctl -u bot-fig-whatsapp -f -o cat` |
| Ver o conversor Java | `journalctl -u bot-fig-conversor -f -o cat` |
| Reiniciar o bot | `sudo systemctl restart bot-fig-whatsapp` |
| Atualizar o código | `cd ~/bot-fig && git pull && bash deploy/instalar-servidor.sh` |
| Parar o bot | `sudo systemctl stop bot-fig-whatsapp` |

Para atualizar: faça push das mudanças do PC para o GitHub e rode a linha "Atualizar o
código" no servidor. A sessão do WhatsApp é mantida.

---

## Problemas comuns

| Sintoma | Causa provável | O que fazer |
|---|---|---|
| Loop de `Conexão fechada (status 440)` | O bot está rodando em outro lugar também (PC?) | Desligue a outra cópia |
| `status 401` e o bot para | O WhatsApp desconectou o aparelho | `rm -rf ~/bot-fig/bot-figurinhas-bridge/sessao_auth`, `sudo systemctl restart bot-fig-whatsapp` e escaneie o QR de novo (passo 5) |
| `status 405` | Versão do WhatsApp Web desatualizada | O bot já busca a versão atual ao conectar; se persistir, atualize a Baileys (`npm install @whiskeysockets/baileys@latest`) |
| Figurinha volta sem converter | Conversor Java caiu | `journalctl -u bot-fig-conversor -o cat` para ver o erro |
| A máquina sumiu do painel | Recuperada por ociosidade | Veja "Sobre máquinas ociosas" no passo 1 |

**Segurança:** a pasta `sessao_auth/` no servidor dá acesso à conta do WhatsApp do bot.
Não compartilhe a chave SSH e não copie essa pasta para lugares públicos.
