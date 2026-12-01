// Envio EXPERIMENTAL de figurinha com som.
//
// Formato descoberto capturando uma figurinha com som real (nov/2026). A Baileys
// ainda não conhece esses campos, então eles são escritos "na mão":
//
//   Message
//   └─ #134 (envelope novo, no estilo FutureProofMessage)
//      └─ #1 Message
//         └─ #26 stickerMessage (WebP normal)
//            └─ #26 (campo novo) AudioMessage  →  áudio OGG/Opus
//
// Se o WhatsApp mudar o formato, é aqui que precisa ajustar.
const crypto = require('crypto');
const { proto, prepareWAMessageMedia } = require('@whiskeysockets/baileys');
const { Writer, Reader } = require('protobufjs/minimal.js');
const { reempacotarComoWhatsApp } = require('./ogg-opus');

const CAMPO_ENVELOPE_NA_MENSAGEM = 134;
const CAMPO_MENSAGEM_NO_ENVELOPE = 1;
const CAMPO_STICKER_NA_MENSAGEM = 26;
const CAMPO_AUDIO_NA_FIGURINHA = 26;
const CAMPO_CONTEXT_INFO = 17;
const CAMPO_CHAVE_NO_CONTEXT_INFO = 74;

const BYTES_DO_ENVELOPE = Symbol('figurinhaComSom');

function escreverBytes(writer, campo, bytes) {
    writer.uint32((campo << 3) | 2).bytes(bytes);
}

// Na captura, a figurinha e o áudio levam um contextInfo com {#74: {1: 1, 2: mediaKey}}.
// Não sabemos para que serve, então copiamos igual.
function contextInfoComChave(mediaKey) {
    const interno = Writer.create();
    interno.uint32((1 << 3) | 0).uint32(1);
    escreverBytes(interno, 2, mediaKey);
    const ctx = Writer.create();
    escreverBytes(ctx, CAMPO_CHAVE_NO_CONTEXT_INFO, interno.finish());
    return ctx.finish();
}

// Separa uma mensagem codificada em campos (número + bytes crus de cada campo).
function separarCampos(buffer) {
    const r = Reader.create(buffer);
    const campos = [];
    while (r.pos < r.len) {
        const inicio = r.pos;
        const tag = r.uint32();
        r.skipType(tag & 7);
        campos.push({ numero: tag >>> 3, bruto: buffer.subarray(inicio, r.pos) });
    }
    return campos;
}

function campoBytes(numero, bytes) {
    const w = Writer.create();
    escreverBytes(w, numero, bytes);
    return { numero, bruto: w.finish() };
}

function campoInteiro(numero, valor) {
    const w = Writer.create();
    w.uint32((numero << 3) | 0).uint32(valor);
    return { numero, bruto: w.finish() };
}

// Codifica com a Baileys, junta os campos extras e deixa tudo em ordem de número,
// igual ao que o WhatsApp envia.
function codificarComExtras(tipo, objeto, extras) {
    const base = separarCampos(tipo.encode(tipo.fromObject(objeto)).finish());
    const todos = [...base, ...extras].sort((a, b) => a.numero - b.numero);
    return Buffer.concat(todos.map(c => c.bruto));
}

// Monta o conteúdo do campo #134 a partir de uma figurinha e um áudio já enviados ao servidor.
function montarEnvelope(stickerMessage, audioMessage) {
    const { contextInfo: _ignorado1, ...sticker } = stickerMessage;
    const { contextInfo: _ignorado2, ...audio } = audioMessage;

    const extrasAudio = [];
    if (audio.mediaKey) extrasAudio.push(campoBytes(CAMPO_CONTEXT_INFO, contextInfoComChave(audio.mediaKey)));
    const bytesAudio = codificarComExtras(proto.Message.AudioMessage, audio, extrasAudio);

    const extrasSticker = [campoInteiro(24, 0), campoBytes(CAMPO_AUDIO_NA_FIGURINHA, bytesAudio)];
    if (sticker.mediaKey) extrasSticker.push(campoBytes(CAMPO_CONTEXT_INFO, contextInfoComChave(sticker.mediaKey)));
    const bytesSticker = codificarComExtras(proto.Message.StickerMessage, sticker, extrasSticker);

    const wMensagem = Writer.create();
    escreverBytes(wMensagem, CAMPO_STICKER_NA_MENSAGEM, bytesSticker);

    const wEnvelope = Writer.create();
    escreverBytes(wEnvelope, CAMPO_MENSAGEM_NO_ENVELOPE, wMensagem.finish());
    return wEnvelope.finish();
}

// Faz a Baileys escrever o campo #134 quando a mensagem estiver marcada.
// O stickerMessage de topo existe só para a Baileys tratar o envio como figurinha
// (atributos mediatype/type); ele NÃO vai na mensagem, igual à figurinha real.
function instalarCodificador() {
    const encodeOriginal = proto.Message.encode;
    proto.Message.encode = function (mensagem, writer) {
        if (mensagem && mensagem[BYTES_DO_ENVELOPE]) {
            const { stickerMessage: _soParaBaileys, ...resto } = mensagem;
            const w = encodeOriginal.call(this, resto, writer);
            escreverBytes(w, CAMPO_ENVELOPE_NA_MENSAGEM, mensagem[BYTES_DO_ENVELOPE]);
            return w;
        }
        return encodeOriginal.call(this, mensagem, writer);
    };
}

// Duração exata de um OGG/Opus em segundos, lendo a posição do último pacote
// (sem dependências extras). Retorna 0 se não conseguir ler.
function duracaoOggOpusExata(buffer) {
    const ultimaPagina = buffer.lastIndexOf(Buffer.from('OggS'));
    const cabecalhoOpus = buffer.indexOf(Buffer.from('OpusHead'));
    if (ultimaPagina < 0 || cabecalhoOpus < 0) return 0;
    const granulo = Number(buffer.readBigUInt64LE(ultimaPagina + 6));
    const preSkip = buffer.readUInt16LE(cabecalhoOpus + 10);
    return (granulo - preSkip) / 48000;
}

// Duração inteira que vai no campo "seconds" da mensagem.
function duracaoOggOpusSegundos(buffer) {
    return Math.max(1, Math.round(duracaoOggOpusExata(buffer)));
}

async function enviarFigurinhaComSom(sock, jid, bufferWebp, bufferOggOriginal, logger) {
    const opcoes = { upload: sock.waUploadToServer, logger };

    // O som da figurinha só toca se o OGG estiver montado como o app monta.
    // O do ffmpeg dá "Não foi possível reproduzir o som" (confirmado com teste no WhatsApp, 26/11).
    const bufferOgg = reempacotarComoWhatsApp(bufferOggOriginal);

    const { stickerMessage } = await prepareWAMessageMedia({ sticker: bufferWebp }, opcoes);
    stickerMessage.isAnimated = true;

    const { audioMessage } = await prepareWAMessageMedia({
        audio: bufferOgg,
        mimetype: 'audio/ogg; codecs=opus',
        seconds: duracaoOggOpusSegundos(bufferOgg)
    }, opcoes);

    const mensagem = {
        stickerMessage,
        messageContextInfo: { messageSecret: crypto.randomBytes(32) },
        [BYTES_DO_ENVELOPE]: montarEnvelope(stickerMessage, audioMessage)
    };

    await sock.relayMessage(jid, mensagem, {});
}

module.exports = { instalarCodificador, enviarFigurinhaComSom, montarEnvelope, duracaoOggOpusSegundos, duracaoOggOpusExata };
