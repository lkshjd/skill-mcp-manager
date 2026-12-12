declare module 'write-file-atomic' {
  const write: (path: string, data: string | Buffer, options?: { mode?: number }) => Promise<void>;
  export default write;
}
