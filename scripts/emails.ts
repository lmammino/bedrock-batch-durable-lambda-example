// Generates fake supplier emails, each with the purchase order a careful reader would extract
// from it. Deterministic (seeded), so tests and sample files are reproducible.
//
// The emails are deliberately messy in the ways that make regexes give up: quoted threads where a
// later message corrects an earlier one, tables pasted as text, missing SKUs, several languages.

export interface OrderLine {
  sku: string | null
  description: string
  quantity: number
  unitPrice: number
}
export interface Order {
  supplier: string
  orderNumber: string | null
  currency: string
  deliveryDate: string | null
  lines: OrderLine[]
  total: number
}
export interface SampleEmail {
  id: string
  text: string
  expected: Order
}

const SUPPLIERS = [
  'Acme Fasteners Ltd',
  'Nordic Packaging AB',
  'Rossi Forniture Srl',
  'Brightline Office Supplies',
  'Hoffmann Werkzeuge GmbH',
  'Iberia Textiles SL',
]
const PRODUCTS = [
  { sku: 'BLT-M8-50', description: 'M8 x 50 hex bolts (box of 100)', unitPrice: 12.4 },
  { sku: 'WSH-M8', description: 'M8 washers (box of 200)', unitPrice: 6.15 },
  { sku: 'BOX-40', description: 'Shipping box 40x30x20', unitPrice: 0.85 },
  { sku: 'TAPE-48', description: 'Packing tape 48mm', unitPrice: 2.3 },
  { sku: 'PAP-A4', description: 'A4 paper, 500 sheets', unitPrice: 4.99 },
  { sku: 'GLV-L', description: 'Work gloves, size L', unitPrice: 3.75 },
]
const CURRENCIES = ['EUR', 'GBP', 'USD', 'SEK']

/** A small seeded PRNG (mulberry32), so every run generates the same emails. */
function random(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100
const money = (n: number) => n.toFixed(2)

export function generateEmails(count: number, seed = 42): SampleEmail[] {
  const rnd = random(seed)
  const pick = <T>(items: T[]): T => items[Math.floor(rnd() * items.length)]
  const emails: SampleEmail[] = []

  for (let i = 1; i <= count; i++) {
    const id = `email-${String(i).padStart(4, '0')}`
    const supplier = pick(SUPPLIERS)
    const currency = pick(CURRENCIES)
    const orderNumber = rnd() < 0.85 ? `PO-${2026}${String(1000 + i)}` : null
    const day = 1 + Math.floor(rnd() * 28)
    const deliveryDate = rnd() < 0.8 ? `2026-12-${String(day).padStart(2, '0')}` : null
    const lineCount = 1 + Math.floor(rnd() * 3)
    const lines: OrderLine[] = []
    for (let l = 0; l < lineCount; l++) {
      const product = PRODUCTS[(i + l) % PRODUCTS.length]
      lines.push({
        sku: rnd() < 0.85 ? product.sku : null,
        description: product.description,
        quantity: 1 + Math.floor(rnd() * 40),
        unitPrice: product.unitPrice,
      })
    }

    const style = i % 4
    let text: string
    if (style === 3) {
      // A correction in a quoted thread: the latest message wins.
      const original = lines[0].quantity
      lines[0] = { ...lines[0], quantity: original + 2 }
      text = [
        `Hi, small change: please make it ${lines[0].quantity} of the first item, not ${original}. Everything else stays the same.`,
        `Thanks, ${supplier}`,
        '',
        '> On Mon, 1 Dec 2026, purchasing wrote:',
        `> Confirming order ${orderNumber ?? '(no reference)'} in ${currency}:`,
        ...lines.map(
          (l, n) =>
            `> - ${n === 0 ? original : l.quantity} x ${l.description}${l.sku ? ` (${l.sku})` : ''} @ ${money(l.unitPrice)}`,
        ),
        deliveryDate ? `> Delivery by ${deliveryDate}.` : '> Delivery date to be confirmed.',
      ].join('\n')
    } else if (style === 2) {
      // A table pasted as plain text.
      text = [
        `Order ${orderNumber ?? 'n/a'} from ${supplier}`,
        '',
        'SKU         | Item                              | Qty | Unit price',
        ...lines.map(
          (l) =>
            `${(l.sku ?? '-').padEnd(11)} | ${l.description.padEnd(33)} | ${String(l.quantity).padStart(3)} | ${money(l.unitPrice)} ${currency}`,
        ),
        '',
        deliveryDate ? `Requested delivery: ${deliveryDate}` : 'Delivery: ASAP',
      ].join('\n')
    } else if (style === 1) {
      // Not in English.
      text = [
        `Buongiorno, vi confermiamo l'ordine ${orderNumber ?? 'senza riferimento'} (${supplier}).`,
        ...lines.map(
          (l) =>
            `${l.quantity} pz. ${l.description}${l.sku ? ` [${l.sku}]` : ''} a ${money(l.unitPrice)} ${currency} cad.`,
        ),
        deliveryDate ? `Consegna entro il ${deliveryDate}.` : 'Data di consegna da definire.',
      ].join('\n')
    } else {
      text = [
        'Hello,',
        `please find our order ${orderNumber ?? ''} below.`.replace('  ', ' '),
        ...lines.map(
          (l) =>
            `* ${l.description}${l.sku ? `, code ${l.sku}` : ''}: ${l.quantity} at ${currency} ${money(l.unitPrice)} each`,
        ),
        deliveryDate ? `We need it by ${deliveryDate}.` : '',
        `Best regards, ${supplier}`,
      ].join('\n')
    }

    const total = round2(lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0))
    emails.push({
      id,
      text,
      expected: { supplier, orderNumber, currency, deliveryDate, lines, total },
    })
  }
  return emails
}
