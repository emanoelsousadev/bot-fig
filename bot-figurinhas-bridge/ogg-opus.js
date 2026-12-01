// Reempacota um arquivo OGG/Opus do jeito que o app do WhatsApp grava.
//
// O som da figurinha só toca com o áudio gerado pelo app; o do ffmpeg dá
// "Não foi possível reproduzir o som da figurinha". O conteúdo de áudio (pacotes
// Opus) é o mesmo, o que muda é o "envelope" OGG. O ffmpeg grava a posição das
// páginas (granule) com 1 amostra a menos (ex.: 47999 em vez de 48000) e com
// metadados próprios. Aqui os pacotes são copiados como estão e o OGG é
// remontado com posições exatas, vendor "WhatsApp" e páginas de ~1 s.
//
// Testado no WhatsApp (26/11): o áudio do ffmpeg só tocou depois de reempacotado.
// Mudar só a banda, a duração, o modo voz ou a assinatura não resolveu.
const crypto = require('crypto');

const PACOTES_POR_PAGINA = 50;

// CRC das páginas OGG (polinômio 0x04C11DB7, sem reflexão).
const TABELA_CRC = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let r = i << 24;
        for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04C11DB7) : (r << 1);
        t[i] = r >>> 0;
    }
    return t;
})();

function crcOgg(buf) {
    let crc = 0;
    for (const byte of buf) crc = ((crc << 8) ^ TABELA_CRC[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
    return crc;
}

// Lê todos os pacotes de um OGG (junta pacotes que atravessam páginas).
function lerPacotesOgg(buffer) {
    const pacotes = [];
    let ultimaGranule = 0n;
    let pos = 0;
    let parcial = [];
    while (pos < buffer.length) {
        if (buffer.toString('ascii', pos, pos + 4) !== 'OggS') throw new Error(`OGG inválido na posição ${pos}`);
        const granule = buffer.readBigInt64LE(pos + 6);
        const nSegmentos = buffer[pos + 26];
        const segmentos = buffer.subarray(pos + 27, pos + 27 + nSegmentos);
        let p = pos + 27 + nSegmentos;
        for (const tamanho of segmentos) {
            parcial.push(buffer.subarray(p, p + tamanho));
            p += tamanho;
            if (tamanho < 255) {
                pacotes.push(Buffer.concat(parcial));
                parcial = [];
            }
        }
        if (granule >= 0n) ultimaGranule = granule;
        pos = p;
    }
    return { pacotes, ultimaGranule };
}

// Quantas amostras (a 48 kHz) um pacote Opus representa, pelo byte TOC (RFC 6716).
function amostrasDoPacote(pacote) {
    const toc = pacote[0];
    const config = toc >> 3;
    let ms;
    if (config < 12) ms = [10, 20, 40, 60][config & 3];          // SILK
    else if (config < 16) ms = [10, 20][config & 1];             // híbrido
    else ms = [2.5, 5, 10, 20][config & 3];                      // CELT
    const codigo = toc & 3;
    const quadros = codigo === 0 ? 1 : codigo === 3 ? (pacote[1] & 0x3f) : 2;
    return Math.round(ms * 48) * quadros;
}

function montarPagina({ flags, granule, serial, sequencia, pacotes }) {
    const lacing = [];
    for (const pacote of pacotes) {
        let resto = pacote.length;
        while (resto >= 255) { lacing.push(255); resto -= 255; }
        lacing.push(resto);
    }
    if (lacing.length > 255) throw new Error('página com segmentos demais');
    const cabecalho = Buffer.alloc(27);
    cabecalho.write('OggS', 0, 'ascii');
    cabecalho[4] = 0;
    cabecalho[5] = flags;
    cabecalho.writeBigInt64LE(BigInt(granule), 6);
    cabecalho.writeUInt32LE(serial, 14);
    cabecalho.writeUInt32LE(sequencia, 18);
    cabecalho[26] = lacing.length;
    const pagina = Buffer.concat([cabecalho, Buffer.from(lacing), ...pacotes]);
    pagina.writeUInt32LE(crcOgg(pagina), 22);
    return pagina;
}

function reempacotarComoWhatsApp(buffer) {
    const { pacotes, ultimaGranule } = lerPacotesOgg(buffer);
    const [opusHead, , ...dados] = pacotes;
    if (!opusHead || opusHead.toString('ascii', 0, 8) !== 'OpusHead') throw new Error('não é um OGG/Opus');

    const vendor = Buffer.from('WhatsApp');
    const opusTags = Buffer.concat([
        Buffer.from('OpusTags'),
        Buffer.from(Uint32Array.of(vendor.length).buffer), vendor,
        Buffer.from(Uint32Array.of(0).buffer)
    ]);

    const serial = crypto.randomBytes(4).readUInt32LE(0);
    let sequencia = 0;
    const paginas = [
        montarPagina({ flags: 2, granule: 0, serial, sequencia: sequencia++, pacotes: [opusHead] }),
        montarPagina({ flags: 0, granule: 0, serial, sequencia: sequencia++, pacotes: [opusTags] })
    ];

    let amostras = 0;
    for (let i = 0; i < dados.length; i += PACOTES_POR_PAGINA) {
        const grupo = dados.slice(i, i + PACOTES_POR_PAGINA);
        for (const p of grupo) amostras += amostrasDoPacote(p);
        const ultima = i + PACOTES_POR_PAGINA >= dados.length;
        // Na última página, a posição final marca onde o áudio realmente acaba
        // (corta o enchimento do último pacote), como no arquivo original.
        const granule = ultima ? Math.min(amostras, Number(ultimaGranule)) : amostras;
        paginas.push(montarPagina({ flags: ultima ? 4 : 0, granule, serial, sequencia: sequencia++, pacotes: grupo }));
    }
    return Buffer.concat(paginas);
}

module.exports = { reempacotarComoWhatsApp, lerPacotesOgg, amostrasDoPacote, crcOgg };
