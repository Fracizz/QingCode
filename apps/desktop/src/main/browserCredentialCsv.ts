const MAX_ROWS = 10_000

type CsvAccount = { origin: string; username: string; password: string }

function readRows(csv: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let state: 'plain' | 'quoted' | 'closed' = 'plain'

  const endField = () => {
    row.push(field)
    field = ''
    state = 'plain'
  }
  const endRow = () => {
    endField()
    if (row.some((value) => value !== '')) rows.push(row)
    if (rows.length > MAX_ROWS + 1) throw new Error('Too many browser credentials in CSV')
    row = []
  }

  for (let i = csv.charCodeAt(0) === 0xfeff ? 1 : 0; i < csv.length; i++) {
    const char = csv[i]
    if (state === 'quoted') {
      if (char !== '"') field += char
      else if (csv[i + 1] === '"') {
        field += '"'
        i++
      } else {
        state = 'closed'
      }
    } else if (char === ',') {
      endField()
    } else if (char === '\r' || char === '\n') {
      endRow()
      if (char === '\r' && csv[i + 1] === '\n') i++
    } else if (state === 'closed' || (char === '"' && field !== '')) {
      throw new Error('Invalid browser credentials CSV')
    } else if (char === '"') {
      state = 'quoted'
    } else {
      field += char
    }
  }
  if (state === 'quoted') throw new Error('Invalid browser credentials CSV')
  endRow()
  return rows
}

export function parseBrowserCredentialCsv(csv: string): (CsvAccount | null)[] {
  const [header = [], ...rows] = readRows(csv)
  const fields = header.map((value) => value.trim().toLowerCase())
  const column = (name: string) => {
    const index = fields.indexOf(name)
    if (index === -1 || index !== fields.lastIndexOf(name)) throw new Error('Invalid browser credentials CSV columns')
    return index
  }
  const url = column('url')
  const username = column('username')
  const password = column('password')
  return rows.map((row) => row.length === header.length
    ? { origin: row[url]!, username: row[username]!, password: row[password]! }
    : null)
}
