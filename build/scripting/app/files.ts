// Reading part of a file. Scripting's FileEntity.read can answer with no bytes for any file (seen on iOS 27.2.1),
// so the file is read whole and sliced. The last one is kept until its end is reached, as a file is read in pieces.

let held: { key: string, data: Data } | null = null

/** The bytes of a file from `offset`, at most `length` of them and none past its end. */
export async function readRange(path: string, offset: number, length: number): Promise<Data> {
  const { size, modificationDate } = FileManager.statSync(path)
  const key = path + "\n" + size + "\n" + modificationDate
  // a read from the start is a new pass, so it takes the file as it is now
  if (offset === 0 || held?.key !== key) held = { key, data: await FileManager.readAsData(path) }
  const { data } = held
  const end = Math.min(offset + length, data.size)
  if (end >= data.size) held = null
  return data.slice(offset, end)
}
