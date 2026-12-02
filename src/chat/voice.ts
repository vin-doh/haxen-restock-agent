// Voice notes to text, on the owner's own machine: ffmpeg's built-in `whisper` filter (whisper.cpp)
// with a local model file. No audio is sent to any outside service.
//
// Setup: ffmpeg 8 or newer, and a whisper.cpp model, e.g. ggml-base.en.bin from
// https://huggingface.co/ggerganov/whisper.cpp. Then in .env: WHISPER_MODEL=path/to/ggml-base.en.bin
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

/** Paths inside an ffmpeg filter argument: forward slashes, and ':' escaped (it separates options). */
export function filterPath(p: string): string {
  return p.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "\\'");
}

export function whisperTranscriber(modelPath: string, language = "en", ffmpeg = process.env.FFMPEG || "ffmpeg"): (audio: Uint8Array) => Promise<string> {
  const model = resolve(modelPath);
  if (!existsSync(model)) throw new Error(`WHISPER_MODEL file not found: ${model}`);
  if (!/^[a-z]{2}$|^auto$/.test(language)) throw new Error(`WHISPER_LANGUAGE must be a two-letter code or "auto", not "${language}"`);
  return async (audio) => {
    const dir = await mkdtemp(join(tmpdir(), "restock-voice-"));
    try {
      await writeFile(join(dir, "note.oga"), audio);
      // Run inside the temp dir so the output file name has no drive letter; the model path is
      // relative to it where possible (same drive), otherwise escaped.
      const rel = relative(dir, model);
      const modelArg = filterPath(/^[A-Za-z]:/.test(rel) ? rel : rel || model);
      const args = [
        "-nostdin", "-hide_banner", "-loglevel", "info",
        "-i", "note.oga",
        // queue=60: hear the whole note at once. The default (3 s) cuts words in half at the joins,
        // which on a real 4-second order turned "5 paracetamol" into "5 paras".
        "-af", `whisper=model=${modelArg}:language=${language}:queue=60:destination=heard.txt:format=text`,
        "-f", "null", "-",
      ];
      await new Promise<void>((ok, fail) => {
        const p = spawn(ffmpeg, args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
        let err = "";
        p.stderr.on("data", (d) => (err += String(d)).length > 4000 && (err = err.slice(-4000)));
        const timer = setTimeout(() => p.kill(), 120_000);
        p.on("error", (e) => {
          clearTimeout(timer);
          fail(new Error(`could not start ffmpeg (${(e as Error).message}); install ffmpeg 8+ or set FFMPEG`));
        });
        p.on("close", (code) => {
          clearTimeout(timer);
          // The useful reason is in the whisper filter's own lines (e.g. "failed to load model").
          const lines = err.trim().split(/\r?\n/);
          const why = lines.filter((l) => /whisper/i.test(l)).slice(-2).join(" ") || lines.slice(-2).join(" ");
          code === 0 ? ok() : fail(new Error(`ffmpeg could not transcribe the voice note: ${why.replace(/\[\w+ @ [0-9a-fx]+\] /gi, "")}`));
        });
      });
      const heard = existsSync(join(dir, "heard.txt")) ? await readFile(join(dir, "heard.txt"), "utf8") : "";
      return cleanTranscript(heard);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

/** Whisper's text output: one segment per line, sometimes with "[BLANK_AUDIO]" or "(music)" markers. */
export function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
