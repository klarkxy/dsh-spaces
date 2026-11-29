/**
 * Browser-safe Server-Sent Events reader for the workbench state stream.
 * Self-contained: the portal embeds this function with `.toString()`. Keep all
 * helpers inline: bundled output must not reference module-scope or transform
 * helper functions.
 */
export async function* readWorkbenchEventFrames(response: Response): AsyncGenerator<{ event: string; data: unknown }> {
  if (!response.body) {
    const error = new Error("The event stream has no body.");
    error.name = "WorkbenchEventsInvalid";
    throw error;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  const frameLimit = 4 * 1024 * 1024;
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      try {
        buffer += decoder.decode(chunk.value, { stream: true });
      } catch {
        const error = new Error("The event stream is not valid UTF-8.");
        error.name = "WorkbenchEventsInvalid";
        throw error;
      }
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const text = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (encoder.encode(text).byteLength > frameLimit) {
          const error = new Error("The event stream frame is too large.");
          error.name = "WorkbenchEventsInvalid";
          throw error;
        }
        let event = "";
        let data = "";
        let hasData = false;
        for (const line of text.split(/\r?\n/)) {
          if (!line || line.startsWith(":")) continue;
          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          let value = colon === -1 ? "" : line.slice(colon + 1);
          if (value.startsWith(" ")) value = value.slice(1);
          if (field === "event") event = value;
          else if (field === "data") {
            data += (hasData ? "\n" : "") + value;
            hasData = true;
          }
        }
        if (!event || !hasData) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          const error = new Error("The event stream frame is not valid JSON.");
          error.name = "WorkbenchEventsInvalid";
          throw error;
        }
        yield { event, data: parsed };
      }
      if (encoder.encode(buffer).byteLength > frameLimit) {
        const error = new Error("The event stream frame is too large.");
        error.name = "WorkbenchEventsInvalid";
        throw error;
      }
    }
    try {
      buffer += decoder.decode();
    } catch {
      const error = new Error("The event stream is not valid UTF-8.");
      error.name = "WorkbenchEventsInvalid";
      throw error;
    }
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const text = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      if (encoder.encode(text).byteLength > frameLimit) {
        const error = new Error("The event stream frame is too large.");
        error.name = "WorkbenchEventsInvalid";
        throw error;
      }
      let event = "";
      let data = "";
      let hasData = false;
      for (const line of text.split(/\r?\n/)) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") {
          data += (hasData ? "\n" : "") + value;
          hasData = true;
        }
      }
      if (!event || !hasData) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        const error = new Error("The event stream frame is not valid JSON.");
        error.name = "WorkbenchEventsInvalid";
        throw error;
      }
      yield { event, data: parsed };
    }
  } finally {
    // Cancellation is best-effort; a cloned or broken body must not keep the
    // invalid-frame failure from reaching the caller.
    void reader.cancel().catch(() => undefined);
  }
}
