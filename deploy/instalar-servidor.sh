#!/usr/bin/env bash
# Instala e configura o bot de figurinhas num servidor Ubuntu (ex.: Oracle Cloud Always Free).
#
# Uso, dentro da pasta do projeto, como usuário normal (o script chama sudo quando precisa):
#     bash deploy/instalar-servidor.sh
#
# Pode rodar de novo quando atualizar o código (git pull): reinstala dependências,
# recompila o Java e reinicia os serviços. A sessão do WhatsApp (sessao_auth) é mantida.
set -euo pipefail

PASTA_PROJETO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASTA_BOT="$PASTA_PROJETO/bot-figurinhas-bridge"
PASTA_JAVA="$PASTA_PROJETO/java-fig"
USUARIO="$(id -un)"
VERSAO_NODE=24

passo() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
aviso() { printf '\033[1;33m[aviso]\033[0m %s\n' "$*"; }

if [ "$(id -u)" -eq 0 ]; then
    echo "Rode como usuário normal (ex.: ubuntu), não como root. O script usa sudo quando precisa."
    exit 1
fi
if [ ! -f "$PASTA_BOT/index.js" ] || [ ! -f "$PASTA_JAVA/src/ConversorFigurinhaServer.java" ]; then
    echo "Não achei o projeto em $PASTA_PROJETO. Rode o script de dentro da pasta clonada."
    exit 1
fi

passo "Atualizando pacotes do sistema e instalando Java, ffmpeg e git"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl git ffmpeg openjdk-21-jdk-headless

if ! ffmpeg -hide_banner -encoders 2>/dev/null | grep -q libopus; then
    echo "O ffmpeg instalado não tem o codificador libopus, necessário para figurinhas com som."
    exit 1
fi

passo "Instalando Node.js $VERSAO_NODE"
versao_atual="$(node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/' || true)"
if [ -z "$versao_atual" ] || [ "$versao_atual" -lt 22 ]; then
    curl -fsSL "https://deb.nodesource.com/setup_${VERSAO_NODE}.x" | sudo -E bash -
    sudo apt-get install -y nodejs
fi
echo "Node $(node -v), npm $(npm -v), $(java -version 2>&1 | head -1)"

# Máquinas pequenas (ex.: 1 GB) travam convertendo vídeo sem memória de troca.
memoria_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)
if [ "$memoria_mb" -lt 2048 ] && ! swapon --show | grep -q .; then
    passo "Pouca memória (${memoria_mb} MB): criando 2 GB de swap"
    sudo fallocate -l 2G /swapfile
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
    sudo swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab > /dev/null
fi

passo "Instalando dependências do bot (npm ci)"
(cd "$PASTA_BOT" && npm ci --omit=dev)

passo "Compilando o servidor Java"
mkdir -p "$PASTA_JAVA/out" "$PASTA_PROJETO/temp_conversao"
javac -encoding UTF-8 -d "$PASTA_JAVA/out" "$PASTA_JAVA/src/ConversorFigurinhaServer.java"

passo "Criando os serviços (iniciam sozinhos com o servidor e reiniciam se caírem)"
JAVA_BIN="$(command -v java)"
NODE_BIN="$(command -v node)"

sudo tee /etc/systemd/system/bot-fig-conversor.service > /dev/null <<EOF
[Unit]
Description=Bot de figurinhas - conversor Java (ffmpeg)
After=network-online.target
Wants=network-online.target

[Service]
User=$USUARIO
WorkingDirectory=$PASTA_PROJETO
ExecStart=$JAVA_BIN -Xmx512m -cp $PASTA_JAVA/out ConversorFigurinhaServer
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/systemd/system/bot-fig-whatsapp.service > /dev/null <<EOF
[Unit]
Description=Bot de figurinhas - conexão com o WhatsApp (Node)
After=network-online.target bot-fig-conversor.service
Wants=network-online.target bot-fig-conversor.service

[Service]
User=$USUARIO
WorkingDirectory=$PASTA_BOT
ExecStart=$NODE_BIN index.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

# O bot guarda toda mídia recebida; sem limpeza o disco enche com o tempo.
sudo tee /etc/systemd/system/bot-fig-limpeza.service > /dev/null <<EOF
[Unit]
Description=Bot de figurinhas - apaga mídias com mais de 7 dias

[Service]
Type=oneshot
User=$USUARIO
ExecStart=/usr/bin/find $PASTA_BOT/imagens_recebidas $PASTA_BOT/figurinhas_capturadas $PASTA_PROJETO/temp_conversao -type f -mtime +7 -delete
EOF

sudo tee /etc/systemd/system/bot-fig-limpeza.timer > /dev/null <<EOF
[Unit]
Description=Limpeza diária das mídias do bot de figurinhas

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
EOF

mkdir -p "$PASTA_BOT/imagens_recebidas" "$PASTA_BOT/figurinhas_capturadas"

if [ ! -d /run/systemd/system ]; then
    aviso "systemd não está ativo nesta máquina; os serviços foram criados mas não iniciados."
    exit 0
fi

sudo systemctl daemon-reload
sudo systemctl enable bot-fig-conversor.service bot-fig-whatsapp.service bot-fig-limpeza.timer
sudo systemctl restart bot-fig-conversor.service
sudo systemctl restart bot-fig-whatsapp.service
sudo systemctl start bot-fig-limpeza.timer

passo "Pronto!"
if [ ! -f "$PASTA_BOT/sessao_auth/creds.json" ]; then
    cat <<EOF

O bot ainda não está conectado ao WhatsApp. Veja o QR code com:

    journalctl -u bot-fig-whatsapp -f -o cat

Escaneie pelo celular (Aparelhos conectados > Conectar um aparelho) e aperte Ctrl+C
quando aparecer "Conectado ao WhatsApp com sucesso!". O bot continua rodando.
IMPORTANTE: desligue o bot do seu PC antes, senão os dois ficam se derrubando.
EOF
fi
cat <<EOF

Comandos úteis:
    systemctl status bot-fig-whatsapp bot-fig-conversor   # estão rodando?
    journalctl -u bot-fig-whatsapp -f -o cat              # ver o bot ao vivo
    sudo systemctl restart bot-fig-whatsapp               # reiniciar o bot
    git pull && bash deploy/instalar-servidor.sh          # atualizar o código
EOF
