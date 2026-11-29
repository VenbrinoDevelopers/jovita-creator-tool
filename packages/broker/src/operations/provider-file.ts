/** Internal-only bytes. JSON input cannot construct this trusted transport value. */
export class ProviderFile {
  constructor(readonly bytes: Buffer, readonly fileName: string, readonly mimeType: string) {}
}
