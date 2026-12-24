// Claude 2.1.341 stores local commands as user text. Only the exact three-line
// envelope qualifies; an embedded '<' or trailing content makes it literal.
const header = /^<command-name>\/([\w:.-]+)<\/command-name>\r?\n {12}<command-message>\1<\/command-message>\r?\n {12}<command-args>/;
const closing = "</command-args>";

export interface CommandText {
  name: string;
  headerLength: number;
  argsLength: number;
}

export class CommandProbe {
  private head = "";
  private name = "";
  private headerLength = 0;
  private closingLength = 0;

  constructor(private readonly headerBudget: number) {}

  add(chunk: string): boolean {
    if (!this.name) {
      const before = this.head.length;
      this.head += chunk.slice(0, this.headerBudget - before);
      const match = header.exec(this.head);
      if (!match) return this.head.length < this.headerBudget &&
        (this.head.startsWith("<command-name>/") || "<command-name>/".startsWith(this.head));
      this.name = match[1]!;
      this.headerLength = match[0].length;
      this.head = "";
      chunk = chunk.slice(this.headerLength - before);
    }
    if (!this.closingLength) {
      const at = chunk.indexOf("<");
      if (at === -1) return true;
      chunk = chunk.slice(at);
    }
    if (!closing.startsWith(chunk, this.closingLength)) return false;
    this.closingLength += chunk.length;
    return true;
  }

  finish(length: number): CommandText | undefined {
    if (this.closingLength !== closing.length) return;
    return { name: this.name, headerLength: this.headerLength, argsLength: length - this.headerLength - closing.length };
  }
}

// The raw read window includes overlap on either side, so the header shift
// fits without retaining another segment or moving the public cursor.
export function commandWindow(command: CommandText, raw: string, start: number) {
  const { name, headerLength, argsLength } = command;
  const prefix = `/${name}${argsLength ? " " : ""}`;
  const args = raw.slice(Math.max(0, headerLength - start), Math.max(0, headerLength + argsLength - start));
  return {
    text: start <= headerLength ? prefix + args : args,
    start: start <= headerLength ? 0 : start - headerLength + prefix.length,
    total: prefix.length + argsLength,
  };
}
