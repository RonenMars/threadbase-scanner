import { createReadStream } from "fs";
import { readFile } from "fs/promises";

// The lines of a JSONL file, split on "\n" only. Not readline: it also ends a
// line at U+2028 and U+2029, which JSON allows raw inside a string, so a record
// holding one came out as invalid halves and was dropped.
// A `.json` file is one JSON document, often pretty-printed (Gemini CLI's legacy
// session-*.json): it comes out as a single line, or none if it doesn't parse.
export async function* readJsonlLines(filePath: string): AsyncGenerator<string> {
  if (filePath.endsWith(".json")) {
    try {
      yield JSON.stringify(JSON.parse(await readFile(filePath, "utf8")));
    } catch {}
    return;
  }
  let pending = "";
  for await (const chunk of createReadStream(filePath, { encoding: "utf8" })) {
    const lines = (chunk as string).split("\n");
    lines[0] = pending + lines[0];
    pending = lines.pop() as string;
    yield* lines;
  }
  if (pending) yield pending;
}
