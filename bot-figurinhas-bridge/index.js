const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage, normalizeMessageContent, fetchLatestWaWebVersion, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const { instalarInterceptador, retirarBrutosRecentes, analisarBruto } = require('./depurar-protobuf');
const { instalarCodificador, enviarFigurinhaComSom, duracaoOggOpusExata } = require('./figurinha-com-som');
// Guarda os bytes crus de mensagens com campos que a Baileys não conhece
// (necessário para estudar a figurinha com som).
instalarInterceptador();
// Permite escrever os campos novos da figurinha com som (experimental).
instalarCodificador();

const CHAVES_SENSIVEIS = new Set(['mediaKey', 'messageSecret', 'senderKeyHash', 'recipientKeyHash']);

const PASTA_IMAGENS = path.join(__dirname, 'imagens_recebidas');
const PASTA_CAPTURAS = path.join(__dirname, 'figurinhas_capturadas');
for (const pasta of [PASTA_IMAGENS, PASTA_CAPTURAS]) {
    if (!fs.existsSync(pasta)) {
        fs.mkdirSync(pasta);
    }
}

// Palavras na legenda do vídeo que pedem figurinha com som.
const COMANDOS_SOM = ['/som', '/audio', '/áudio'];

function legendaPedeSom(legenda) {
    if (!legenda) return false;
    return legenda.toLowerCase().split(/\s+/).some(palavra => COMANDOS_SOM.includes(palavra));
}

// Campos que a Baileys já conhece em StickerMessage. Qualquer coisa além disso
// pode ser o "pedaço" novo que carrega o áudio.
const CAMPOS_STICKER_CONHECIDOS = new Set([
    'url', 'fileSha256', 'fileEncSha256', 'mediaKey', 'mimetype', 'height', 'width',
    'directPath', 'fileLength', 'mediaKeyTimestamp', 'firstFrameLength', 'firstFrameSidecar',
    'isAnimated', 'pngThumbnail', 'contextInfo', 'stickerSentTs', 'isAvatar', 'isAiSticker',
    'isLottie', 'accessibilityLabel', 'mediaKeyDomain'
]);

// Salva a estrutura (sem os bytes das chaves) e a mídia de uma figurinha recebida,
// para descobrir como o WhatsApp monta as figurinhas com som.
async function capturarFigurinha(msg, conteudo) {
    const nomeBase = `figurinha_${Date.now()}`;
    const json = JSON.stringify(conteudo, (chave, valor) => {
        if (CHAVES_SENSIVEIS.has(chave)) return '<oculto>';
        if (valor instanceof Uint8Array) return `<${valor.length} bytes>`;
        if (valor && valor.type === 'Buffer' && Array.isArray(valor.data)) return `<${valor.data.length} bytes>`;
        return valor;
    }, 2);
    fs.writeFileSync(path.join(PASTA_CAPTURAS, `${nomeBase}.json`), json);

    // Bytes crus com campos que a Baileys descartou (é aqui que deve estar o áudio).
    retirarBrutosRecentes().forEach((bytes, i) => {
        const nomeBruto = `${nomeBase}_bruto${i + 1}`;
        const { desconhecidos, arvore } = analisarBruto(bytes);
        fs.writeFileSync(path.join(PASTA_CAPTURAS, `${nomeBruto}.bin`), bytes);
        fs.writeFileSync(path.join(PASTA_CAPTURAS, `${nomeBruto}.txt`),
            `Campos de topo desconhecidos pela Baileys: ${desconhecidos.join(', ') || '(nenhum)'}\n\n${arvore}\n`);
        console.log(`🧩 Bytes crus salvos em ${nomeBruto}.bin / .txt — campos desconhecidos: ${desconhecidos.join(', ') || '(nenhum no topo)'}`);
    });

    const sticker = conteudo.stickerMessage;
    if (!sticker) {
        console.log(`⚠️ Mensagem de tipo não reconhecido capturada em ${nomeBase}.json`);
        return;
    }

    const camposNovos = Object.keys(sticker).filter(c => !CAMPOS_STICKER_CONHECIDOS.has(c));
    console.log(`🔎 Figurinha recebida (mimetype: ${sticker.mimetype}, animada: ${!!sticker.isAnimated}). Estrutura salva em ${nomeBase}.json`);
    if (camposNovos.length > 0) {
        console.log(`   Campos novos encontrados: ${camposNovos.join(', ')}`);
    }

    try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
        const extensao = (sticker.mimetype || 'application/octet-stream').split('/')[1].split(';')[0];
        fs.writeFileSync(path.join(PASTA_CAPTURAS, `${nomeBase}.${extensao}`), buffer);
        console.log(`   Mídia salva: ${nomeBase}.${extensao} (${buffer.length} bytes)`);
    } catch (erro) {
        console.error('   Não consegui baixar a mídia da figurinha:', erro.message);
    }
}

// O WhatsApp recusa (status 405) clientes que se apresentam com uma versão antiga
// do WhatsApp Web, e a versão que vem dentro da Baileys envelhece. Por isso a versão
// atual é buscada a cada conexão; se a busca falhar, tenta a do repositório da
// Baileys e, por último, usa a que vem na biblioteca.
async function versaoAtualDoWhatsApp() {
    for (const buscar of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
        try {
            const { version, isLatest } = await buscar();
            if (isLatest) return version;
        } catch (_) { /* tenta a próxima */ }
    }
    return undefined;
}

async function iniciarBot() {
    const { state, saveCreds } = await useMultiFileAuthState('sessao_auth');

    const version = await versaoAtualDoWhatsApp();
    console.log(`Conectando como WhatsApp Web ${version ? version.join('.') : '(versão padrão da Baileys)'}`);

    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        ...(version ? { version } : {})
    });
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('Escaneie o QR code abaixo com o WhatsApp Business (TIM):');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const statusCode = (lastDisconnect?.error)?.output?.statusCode;
            const deveReconectar = statusCode !== DisconnectReason.loggedOut;
            console.log(`Conexão fechada (status ${statusCode}). Reconectando?`, deveReconectar);
            if (deveReconectar) {
                setTimeout(iniciarBot, 3000);
            } else {
                console.log('Sessão desconectada pelo WhatsApp (logout). Apague ou renomeie a pasta "sessao_auth" e rode de novo para escanear um novo QR code.');
            }
        } else if (connection === 'open') {
            console.log('Conectado ao WhatsApp com sucesso!');
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        const msg = m.messages[0];
        if (!msg.message) return;
        if (msg.key.fromMe) return;

        const remetente = msg.key.remoteJid;
        // Desembrulha mensagens temporárias / visualização única etc.
        const conteudo = normalizeMessageContent(msg.message) || {};
        const tiposPresentes = Object.keys(conteudo).filter(k => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage');

        console.log(`Mensagem recebida de ${remetente} - tipo: ${tiposPresentes.join(', ') || '(desconhecido)'}`);

        // Figurinha recebida (ou mensagem de tipo que a Baileys não reconhece):
        // salva a estrutura para estudarmos o formato das figurinhas com som.
        if (conteudo.stickerMessage || tiposPresentes.length === 0) {
            await capturarFigurinha(msg, conteudo);
            return;
        }

        const ehImagem = !!conteudo.imageMessage;
        const ehVideo = !!conteudo.videoMessage;

        if (ehImagem || ehVideo) {
            const tipo = ehImagem ? 'imagem' : 'video';
            const extensao = ehImagem ? 'jpg' : 'mp4';
            const emoji = ehImagem ? '📷' : '🎬';
            // Som só vale para vídeo; em foto a legenda é ignorada.
            const pediuSom = ehVideo && legendaPedeSom(conteudo.videoMessage.caption);
            console.log(`${emoji} ${ehImagem ? 'Imagem' : 'Vídeo/GIF'} recebido${pediuSom ? ' (pedido COM SOM)' : ''}! Baixando...`);
            try {
                const buffer = await downloadMediaMessage(
                    msg,
                    'buffer',
                    {},
                    { logger: pino({ level: 'silent' }) }
                );

                const nomeArquivo = `${tipo}_${Date.now()}.${extensao}`;
                const caminhoCompleto = path.join(PASTA_IMAGENS, nomeArquivo);
                fs.writeFileSync(caminhoCompleto, buffer);

                console.log(`Arquivo salvo em: ${caminhoCompleto}`);

                console.log('Enviando para o backend Java converter em figurinha...');
                const base64Original = buffer.toString('base64');

                // Com som, a animação vai até 10 s para acompanhar o áudio.
                const resposta = await fetch(`http://127.0.0.1:8080/converter?tipo=${tipo}${pediuSom ? '&som=1' : ''}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain' },
                    body: base64Original
                });

                if (!resposta.ok) {
                    const textoErro = await resposta.text();
                    throw new Error(`Backend Java retornou status ${resposta.status}: ${textoErro}`);
                }

                const base64Webp = await resposta.text();
                const bufferSticker = Buffer.from(base64Webp, 'base64');

                if (pediuSom && await tentarEnviarComSom(sock, remetente, buffer, bufferSticker)) {
                    return;
                }

                console.log('Enviando figurinha de volta...');
                await sock.sendMessage(remetente, { sticker: bufferSticker });

                console.log('Figurinha enviada com sucesso!');
            } catch (erro) {
                console.error(`Erro ao processar o ${tipo}:`, erro);
            }
        }
    });
}

// Tenta enviar a figurinha com o som do vídeo. Retorna false se não deu,
// e aí o chamador envia a figurinha normal (sem som).
async function tentarEnviarComSom(sock, remetente, bufferVideo, bufferSticker) {
    try {
        console.log('🔊 Extraindo áudio do vídeo no backend Java...');
        const resposta = await fetch('http://127.0.0.1:8080/extrair-audio', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: bufferVideo.toString('base64')
        });

        if (resposta.status === 422) {
            console.log('🔇 O vídeo não tem áudio. Enviando sem som.');
            await sock.sendMessage(remetente, { text: '🔇 Esse vídeo não tem som, então enviei a figurinha sem áudio.' });
            return false;
        }
        if (!resposta.ok) {
            throw new Error(`Backend Java retornou status ${resposta.status}: ${await resposta.text()}`);
        }

        const bufferAudio = Buffer.from(await resposta.text(), 'base64');
        // Registra os dados do áudio: ajuda a investigar se alguma figurinha não tocar o som.
        const duracaoAudio = duracaoOggOpusExata(bufferAudio);
        console.log(`🔊 Áudio: ${duracaoAudio.toFixed(3)} s, ${(bufferAudio.length / 1024).toFixed(1)} KB`);
        if (duracaoAudio > 10) {
            console.warn('⚠️ Áudio passou de 10 s: o WhatsApp provavelmente não vai conseguir tocar o som.');
        }
        console.log('🔊 Enviando figurinha com som (experimental)...');
        await enviarFigurinhaComSom(sock, remetente, bufferSticker, bufferAudio, pino({ level: 'silent' }));
        console.log('Figurinha com som enviada!');
        return true;
    } catch (erro) {
        console.error('Falha ao enviar figurinha com som, enviando sem som:', erro);
        return false;
    }
}

iniciarBot();
