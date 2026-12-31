export interface ParsedMultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface ParsedMultipart {
  fields: Map<string, string>;
  files: ParsedMultipartFile[];
}

export function extractBoundary(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  return match ? (match[1] ?? match[2] ?? null) : null;
}

export function parseMultipart(body: Buffer, boundary: string): ParsedMultipart {
  const fields = new Map<string, string>();
  const files: ParsedMultipartFile[] = [];
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");

  let cursor = body.indexOf(delimiter);
  while (cursor !== -1) {
    cursor += delimiter.length;
    // End boundary "--"
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) break;
    // Skip CRLF after boundary
    if (body[cursor] === 0x0d && body[cursor + 1] === 0x0a) cursor += 2;

    const nextBoundary = body.indexOf(delimiter, cursor);
    if (nextBoundary === -1) break;

    // Trim trailing CRLF before the next boundary
    let partEnd = nextBoundary;
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    }

    const sepIndex = body.indexOf(headerSep, cursor);
    if (sepIndex !== -1 && sepIndex < partEnd) {
      const headerText = body.subarray(cursor, sepIndex).toString("utf8");
      const content = body.subarray(sepIndex + headerSep.length, partEnd);
      const dispMatch = headerText.match(/content-disposition:\s*[^\r\n]*/i);
      const disp = dispMatch?.[0] ?? "";
      const nameMatch = disp.match(/name="([^"]+)"/i);
      const fileMatch = disp.match(/filename="([^"]*)"/i);
      const typeMatch = headerText.match(/content-type:\s*([^\r\n]+)/i);

      if (nameMatch?.[1]) {
        if (fileMatch) {
          files.push({
            name: nameMatch[1],
            filename: fileMatch[1] || "audio.wav",
            contentType: typeMatch?.[1]?.trim() || "audio/wav",
            data: content,
          });
        } else {
          fields.set(nameMatch[1], content.toString("utf8"));
        }
      }
    }

    cursor = nextBoundary;
  }

  return { fields, files };
}
