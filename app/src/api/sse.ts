/** Incremental parser for a `text/event-stream` body: feed decoded text, get each event's data. */
export function sseParser(onData: (data: string) => void): (chunk: string) => void {
  let buffer = "";
  let lines: string[] = [];
  return (chunk) => {
    buffer += chunk;
    let newline = buffer.search(/\r\n|\r|\n/);
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      const width = buffer.startsWith("\r\n", newline) ? 2 : 1;
      buffer = buffer.slice(newline + width);
      if (line === "") {
        if (lines.length > 0) onData(lines.join("\n"));
        lines = [];
      } else if (line.startsWith("data:")) {
        const value = line.slice(5);
        lines.push(value.startsWith(" ") ? value.slice(1) : value);
      }
      newline = buffer.search(/\r\n|\r|\n/);
    }
  };
}
