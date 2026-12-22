function objectSchema(properties, required = []) {
  return {
    type: "object",
    properties,
    required
  };
}

export { objectSchema };
