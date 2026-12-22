import { StringDecoder } from "node:string_decoder";

function encodeJsonLine(message) {
  return `${JSON.stringify(message)}
`;
}

function createLineDecoder(onMessage, onParseError) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  return {
    push(chunk) {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const raw = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (raw.length > 0) {
          try {
            onMessage(JSON.parse(raw));
          } catch (error) {
            if (error instanceof Error) {
              onParseError?.(raw, error);
            } else {
              throw error;
            }
          }
        }
        index = buffer.indexOf("\n");
      }
    }
  };
}

export { encodeJsonLine, createLineDecoder };
