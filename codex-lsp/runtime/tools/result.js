function text(text, details, isError = false) {
  return { content: [{ type: "text", text }], details, isError };
}

export { text };
