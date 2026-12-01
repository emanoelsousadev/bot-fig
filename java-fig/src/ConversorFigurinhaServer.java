import com.sun.net.httpserver.HttpServer;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;

import java.io.*;
import java.net.InetSocketAddress;
import java.nio.file.*;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

public class ConversorFigurinhaServer {

    static final String PASTA_TEMP = "temp_conversao";

    public static void main(String[] args) throws IOException {
        Files.createDirectories(Paths.get(PASTA_TEMP));

        int porta = args.length > 0 ? Integer.parseInt(args[0]) : 8080;
        // Só o bot (na mesma máquina) usa este servidor; não fica exposto na rede.
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", porta), 0);
        server.createContext("/converter", new ConversorHandler());
        server.createContext("/extrair-audio", new ExtratorAudioHandler());
        server.setExecutor(null);
        server.start();

        System.out.println("Servidor Java rodando em http://localhost:" + porta);
        System.out.println("Endpoints disponíveis: POST /converter, POST /extrair-audio");
    }

    // Recebe um vídeo (base64) e devolve o áudio em OGG/Opus (base64),
    // no formato usado pelas figurinhas com som do WhatsApp.
    // O WhatsApp aceita som de figurinha de até 10 s, e o limite é rígido: um áudio de
    // 10,0065 s já dá "Não foi possível reproduzir o som". O Opus sempre acrescenta alguns
    // milissegundos (blocos de 20 ms + pre-skip), então usamos 9,9 s para ter folga.
    // A animação das figurinhas com som usa o mesmo limite, para imagem e som baterem.
    static final double DURACAO_COM_SOM_SEGUNDOS = 9.9;

    // Duração do vídeo em segundos (via ffprobe), ou -1 se não conseguir ler.
    static double duracaoDoVideo(Path video) {
        try {
            Process p = new ProcessBuilder(
                    "ffprobe", "-v", "error",
                    "-show_entries", "format=duration",
                    "-of", "csv=p=0",
                    video.toAbsolutePath().toString()
            ).redirectErrorStream(true).start();
            String saida = new String(p.getInputStream().readAllBytes()).trim();
            p.waitFor();
            return Double.parseDouble(saida);
        } catch (Exception e) {
            return -1;
        }
    }

    static String segundos(double valor) {
        return String.format(Locale.US, "%.3f", valor);
    }

    static class ExtratorAudioHandler implements HttpHandler {

        @Override
        public void handle(HttpExchange exchange) throws IOException {
            if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
                exchange.sendResponseHeaders(405, -1);
                return;
            }

            String idUnico = UUID.randomUUID().toString();
            Path caminhoEntrada = Paths.get(PASTA_TEMP, idUnico + "_entrada.mp4");
            Path caminhoSaida = Paths.get(PASTA_TEMP, idUnico + "_audio.ogg");

            try {
                String base64Recebido = new String(exchange.getRequestBody().readAllBytes());
                Files.write(caminhoEntrada, Base64.getDecoder().decode(base64Recebido));

                // O áudio tem a mesma duração da animação: a do vídeo, até 10 s.
                // Se a faixa de som acabar antes do vídeo, completa com silêncio (apad).
                double duracaoVideo = duracaoDoVideo(caminhoEntrada);
                boolean duracaoConhecida = duracaoVideo > 0;
                double duracaoAudio = duracaoConhecida
                        ? Math.min(duracaoVideo, DURACAO_COM_SOM_SEGUNDOS)
                        : DURACAO_COM_SOM_SEGUNDOS;

                List<String> comando = new ArrayList<>(List.of(
                        "ffmpeg",
                        "-y",
                        "-i", caminhoEntrada.toAbsolutePath().toString(),
                        "-vn",
                        "-map", "0:a:0"
                ));
                if (duracaoConhecida) {
                    comando.addAll(List.of("-af", "apad"));
                }
                // Mesmo formato do áudio gerado pelo app oficial: Opus mono 48 kHz, ~32 kbps,
                // sem os metadados do vídeo original.
                comando.addAll(List.of(
                        "-t", segundos(duracaoAudio),
                        "-map_metadata", "-1",
                        "-c:a", "libopus",
                        "-b:a", "32k",
                        "-ac", "1",
                        "-ar", "48000",
                        caminhoSaida.toAbsolutePath().toString()
                ));
                ProcessBuilder pb = new ProcessBuilder(comando);
                boolean sucesso = ConversorHandler.executarFfmpeg(pb);

                if (!sucesso || !Files.exists(caminhoSaida) || Files.size(caminhoSaida) == 0) {
                    // O caso mais comum é o vídeo não ter faixa de áudio (ex.: GIF).
                    enviarResposta(exchange, 422, "Não foi possível extrair áudio (o vídeo tem som?)");
                    return;
                }

                byte[] bytesAudio = Files.readAllBytes(caminhoSaida);
                enviarResposta(exchange, 200, Base64.getEncoder().encodeToString(bytesAudio));
            } catch (Exception e) {
                e.printStackTrace();
                enviarResposta(exchange, 500, "Erro interno: " + e.getMessage());
            } finally {
                try { Files.deleteIfExists(caminhoEntrada); } catch (IOException ignored) {}
                try { Files.deleteIfExists(caminhoSaida); } catch (IOException ignored) {}
            }
        }
    }

    static void enviarResposta(HttpExchange exchange, int statusCode, String corpo) throws IOException {
        byte[] bytesResposta = corpo.getBytes();
        exchange.sendResponseHeaders(statusCode, bytesResposta.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytesResposta);
        }
    }

    static class ConversorHandler implements HttpHandler {
        @Override
        public void handle(HttpExchange exchange) throws IOException {
            if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
                exchange.sendResponseHeaders(405, -1);
                return;
            }

            String query = exchange.getRequestURI().getQuery();
            String tipo = "imagem";
            if (query != null && query.contains("tipo=video")) {
                tipo = "video";
            }

            // Figurinha com som anima até 10 s (igual ao áudio); sem som, até 6 s (fica mais leve).
            boolean comSom = query != null && query.contains("som=1");
            double duracaoMaxima = comSom ? DURACAO_COM_SOM_SEGUNDOS : DURACAO_MAXIMA_SEGUNDOS;

            String extensaoEntrada = tipo.equals("video") ? "mp4" : "jpg";

            String idUnico = UUID.randomUUID().toString();
            Path caminhoEntrada = Paths.get(PASTA_TEMP, idUnico + "_entrada." + extensaoEntrada);
            Path caminhoSaida = Paths.get(PASTA_TEMP, idUnico + "_saida.webp");

            try {
                String base64Recebido = new String(exchange.getRequestBody().readAllBytes());
                byte[] bytesMidia = Base64.getDecoder().decode(base64Recebido);

                Files.write(caminhoEntrada, bytesMidia);

                boolean sucesso = tipo.equals("video")
                        ? converterVideoParaWebpAnimado(caminhoEntrada, caminhoSaida, duracaoMaxima)
                        : converterImagemParaWebp(caminhoEntrada, caminhoSaida);

                if (!sucesso || !Files.exists(caminhoSaida)) {
                    enviarResposta(exchange, 500, "Erro na conversão da mídia");
                    return;
                }

                byte[] bytesWebp = Files.readAllBytes(caminhoSaida);
                String base64Resultado = Base64.getEncoder().encodeToString(bytesWebp);

                enviarResposta(exchange, 200, base64Resultado);

            } catch (Exception e) {
                e.printStackTrace();
                enviarResposta(exchange, 500, "Erro interno: " + e.getMessage());
            } finally {
                try { Files.deleteIfExists(caminhoEntrada); } catch (IOException ignored) {}
                try { Files.deleteIfExists(caminhoSaida); } catch (IOException ignored) {}
            }
        }

        private boolean converterImagemParaWebp(Path entrada, Path saida) {
            try {
                ProcessBuilder pb = new ProcessBuilder(
                        "ffmpeg",
                        "-y",
                        "-i", entrada.toAbsolutePath().toString(),
                        "-vf", "scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
                        "-pix_fmt", "yuva420p",
                        "-vcodec", "libwebp",
                        saida.toAbsolutePath().toString()
                );
                return executarFfmpeg(pb);
            } catch (Exception e) {
                e.printStackTrace();
                return false;
            }
        }

        static final int DURACAO_MAXIMA_SEGUNDOS = 6;
        static final long TAMANHO_MAXIMO_BYTES = 500 * 1024;

        private boolean converterVideoParaWebpAnimado(Path entrada, Path saida, double duracaoMaxima) {
            // As duas últimas tentativas existem para vídeos de 10 s muito movimentados.
            int[] tentativasFps = { 12, 10, 8, 6, 5 };
            int[] tentativasQualidade = { 60, 45, 30, 25, 20 };

            for (int i = 0; i < tentativasFps.length; i++) {
                boolean ok = executarConversaoAnimada(entrada, saida, tentativasFps[i], tentativasQualidade[i], duracaoMaxima);

                if (!ok) continue;

                try {
                    long tamanho = Files.size(saida);
                    System.out.printf("Tentativa %d: fps=%d qualidade=%d tamanho=%.1fKB%n",
                            i + 1, tentativasFps[i], tentativasQualidade[i], tamanho / 1024.0);

                    if (tamanho <= TAMANHO_MAXIMO_BYTES) {
                        return true;
                    }
                    if (i == tentativasFps.length - 1) {
                        return true;
                    }
                } catch (IOException e) {
                    return false;
                }
            }
            return false;
        }

        private boolean executarConversaoAnimada(Path entrada, Path saida, int fps, int qualidade, double duracaoMaxima) {
            try {
                ProcessBuilder pb = new ProcessBuilder(
                        "ffmpeg",
                        "-y",
                        "-i", entrada.toAbsolutePath().toString(),
                        "-t", segundos(duracaoMaxima),
                        "-an",
                        "-vf", "fps=" + fps + ",scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
                        "-pix_fmt", "yuva420p",
                        "-vcodec", "libwebp",
                        "-loop", "0",
                        "-q:v", String.valueOf(qualidade),
                        "-vsync", "0",
                        saida.toAbsolutePath().toString()
                );
                return executarFfmpeg(pb);
            } catch (Exception e) {
                e.printStackTrace();
                return false;
            }
        }

        static boolean executarFfmpeg(ProcessBuilder pb) throws Exception {
            pb.redirectErrorStream(true);
            Process processo = pb.start();

            try (BufferedReader reader = new BufferedReader(new InputStreamReader(processo.getInputStream()))) {
                while (reader.readLine() != null) {
                }
            }

            int codigoSaida = processo.waitFor();
            return codigoSaida == 0;
        }
    }
}
