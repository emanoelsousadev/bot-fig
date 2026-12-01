// Ferramenta de depuração: guarda os bytes crus das mensagens em que a Baileys
// descartou campos que não conhece (ex.: figurinha com som, que ainda não está
// no WAProto). Sem isso, o conteúdo some antes de chegar no index.js.
const { proto } = require('@whiskeysockets/baileys');
const { Reader } = require('protobufjs/minimal.js');

const TEMPO_MAXIMO_MS = 60 * 1000;
const brutosComCamposDescartados = [];
// Guardado antes de interceptar, para a análise não se capturar sozinha.
const decodeOriginal = proto.Message.decode;

function instalarInterceptador() {
    proto.Message.decode = function (entrada, ...resto) {
        const resultado = decodeOriginal.call(this, entrada, ...resto);
        // Só olha a decodificação de topo (Buffer); chamadas internas recebem um Reader.
        if (entrada instanceof Uint8Array) {
            try {
                const reencodado = proto.Message.encode(resultado).finish();
                if (reencodado.length < entrada.length) {
                    brutosComCamposDescartados.push({ quando: Date.now(), bytes: Buffer.from(entrada) });
                    if (brutosComCamposDescartados.length > 10) brutosComCamposDescartados.shift();
                }
            } catch (_) { /* depuração nunca deve derrubar o bot */ }
        }
        return resultado;
    };
}

// Pega (e remove) os brutos recentes com campos descartados.
function retirarBrutosRecentes() {
    const limite = Date.now() - TEMPO_MAXIMO_MS;
    const recentes = brutosComCamposDescartados.filter(b => b.quando >= limite).map(b => b.bytes);
    brutosComCamposDescartados.length = 0;
    return recentes;
}

// Um campo de topo é "desconhecido" se, sozinho, a Baileys não consegue decodificá-lo.
function campoDeTopoEhDesconhecido(bytesDoCampo) {
    try {
        const msg = decodeOriginal.call(proto.Message, bytesDoCampo);
        return proto.Message.encode(msg).finish().length === 0;
    } catch (_) {
        return true;
    }
}

function lerCampos(buffer) {
    const r = Reader.create(buffer);
    const campos = [];
    while (r.pos < r.len) {
        const inicio = r.pos;
        const tag = r.uint32();
        const numero = tag >>> 3;
        const tipoFio = tag & 7;
        if (numero === 0) throw new Error('campo 0');
        let valor;
        if (tipoFio === 0) valor = r.uint64().toString();
        else if (tipoFio === 1) valor = r.fixed64().toString();
        else if (tipoFio === 2) valor = Buffer.from(r.bytes());
        else if (tipoFio === 5) valor = r.fixed32();
        else throw new Error(`tipo de fio ${tipoFio}`);
        campos.push({ numero, tipoFio, valor, bruto: buffer.subarray(inicio, r.pos) });
    }
    return campos;
}

function pareceTexto(buf) {
    if (buf.length === 0) return true;
    const s = buf.toString('utf8');
    return !s.includes('�') && /^[\x20-\x7E -￿\n\r\t]*$/.test(s);
}

// Mostra a árvore de campos de forma legível (bytes longos ficam resumidos).
function descreverCampos(buffer, nivel = 0) {
    const pad = '  '.repeat(nivel);
    const linhas = [];
    for (const c of lerCampos(buffer)) {
        const cab = `${pad}#${c.numero}`;
        if (c.tipoFio !== 2) {
            linhas.push(`${cab} = ${c.valor}`);
            continue;
        }
        const v = c.valor;
        let sub = null;
        if (v.length > 0 && nivel < 8) {
            try { sub = descreverCampos(v, nivel + 1); } catch (_) { sub = null; }
        }
        if (sub && !pareceTexto(v)) {
            linhas.push(`${cab} {  (${v.length} bytes)`);
            linhas.push(...sub);
            linhas.push(`${pad}}`);
        } else if (pareceTexto(v)) {
            const texto = v.toString('utf8');
            linhas.push(`${cab} = "${texto.length > 200 ? texto.slice(0, 200) + '…' : texto}"`);
        } else {
            linhas.push(`${cab} = <${v.length} bytes> ${v.subarray(0, 16).toString('hex')}${v.length > 16 ? '…' : ''}`);
        }
    }
    return linhas;
}

function analisarBruto(buffer) {
    const desconhecidos = lerCampos(buffer)
        .filter(c => campoDeTopoEhDesconhecido(c.bruto))
        .map(c => c.numero);
    let arvore;
    try { arvore = descreverCampos(buffer).join('\n'); } catch (e) { arvore = `(não consegui ler: ${e.message})`; }
    return { desconhecidos, arvore };
}

module.exports = { instalarInterceptador, retirarBrutosRecentes, analisarBruto };
