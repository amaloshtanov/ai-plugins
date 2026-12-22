function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export { isPlainRecord };
