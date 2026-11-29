export type CarId = 'red' | 'blue' | 'green' | 'yellow'
export function isCarId(value: unknown): value is CarId {
  return value === 'red' || value === 'blue' || value === 'green' || value === 'yellow'
}

export const PAINT_COST = 100
// Row-major order matches the 4×4 spray-can sprite atlas.
export const PAINT_COLORS = {
  green: { label: 'Green', hue: 120, swatch: '#32d65a', cost: PAINT_COST },
  blue: { label: 'Blue', hue: 215, swatch: '#267cff', cost: PAINT_COST },
  red: { label: 'Red', hue: 0, swatch: '#f23c42', cost: PAINT_COST },
  yellow: { label: 'Yellow', hue: 54, swatch: '#f6da36', cost: PAINT_COST },
  orange: { label: 'Orange', hue: 27, swatch: '#ee893d', cost: PAINT_COST },
  violet: { label: 'Violet', hue: 275, swatch: '#a65bdf', cost: PAINT_COST },
  teal: { label: 'Teal', hue: 165, swatch: '#22c5b3', cost: PAINT_COST },
  rose: { label: 'Rose', hue: 330, swatch: '#e65c9e', cost: PAINT_COST },
  lime: { label: 'Lime', hue: 82, swatch: '#a7e82d', cost: PAINT_COST },
  cyan: { label: 'Cyan', hue: 192, swatch: '#25c8f7', cost: PAINT_COST },
  magenta: { label: 'Magenta', hue: 302, swatch: '#ef38d9', cost: PAINT_COST },
  white: { label: 'White', hue: 0, swatch: '#f7f8fa', cost: PAINT_COST },
  black: { label: 'Black', hue: 0, swatch: '#222832', cost: PAINT_COST },
  silver: { label: 'Silver', hue: 0, swatch: '#b9c3cf', cost: PAINT_COST },
  gold: { label: 'Gold', hue: 42, swatch: '#dca741', cost: PAINT_COST },
  turquoise: { label: 'Turquoise', hue: 180, swatch: '#37dfd4', cost: PAINT_COST },
} as const

export type PaintColor = keyof typeof PAINT_COLORS
export type PaintChoice = 'factory' | PaintColor
export const PAINT_IDS = Object.keys(PAINT_COLORS) as PaintColor[]
export const CAR_PALETTE = {
  red: ['rose', 'magenta', 'orange', 'gold'],
  blue: ['cyan', 'turquoise', 'violet', 'silver'],
  green: ['lime', 'teal', 'green', 'yellow'],
  yellow: ['white', 'black', 'red', 'blue'],
} as const satisfies Record<CarId, readonly PaintColor[]>
export type PaintInventory = Readonly<Record<PaintColor, number>>

export function createPaintInventory(count = 0): PaintInventory {
  const inventory = Object.fromEntries(PAINT_IDS.map(color => [color, count])) as Record<PaintColor, number>
  return inventory
}

export function paintTotal(inventory: PaintInventory): number {
  return PAINT_IDS.reduce((sum, color) => sum + inventory[color], 0)
}

export function decodePaintInventory(value: unknown): PaintInventory | null {
  if (!object(value) || Object.keys(value).length !== PAINT_IDS.length) return null
  const inventory = { ...createPaintInventory() }
  for (const color of PAINT_IDS) {
    const count = value[color]
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null
    inventory[color] = count
  }
  return Number.isSafeInteger(paintTotal(inventory)) ? inventory : null
}

export function addRandomCans(inventory: PaintInventory, count: number, random: () => number): PaintInventory {
  const next = { ...inventory }
  for (let i = 0; i < count; i++) {
    const color = PAINT_IDS[Math.floor(random() * PAINT_IDS.length)]
    if (!color) throw new Error('Invalid paint reward random value')
    next[color]++
  }
  return next
}

export function receivedPaint(before: PaintInventory, after: PaintInventory): PaintColor[] {
  return PAINT_IDS.flatMap(color => Array.from({ length: Math.max(0, Math.min(5, after[color] - before[color])) }, () => color))
}

export interface CarPaint {
  readonly owned: readonly PaintColor[]
  readonly equipped: PaintChoice
}
export type PaintGarage = Readonly<Partial<Record<CarId, CarPaint>>>

export const FACTORY_PAINT: CarPaint = { owned: [], equipped: 'factory' }
export function isPaintColor(value: unknown): value is PaintColor {
  return typeof value === 'string' && Object.hasOwn(PAINT_COLORS, value)
}

export function getCarPaint(garage: PaintGarage | undefined, car: CarId): CarPaint {
  return garage?.[car] ?? FACTORY_PAINT
}

export function selectCarPaint(garage: PaintGarage | undefined, inventory: PaintInventory, car: CarId, choice: PaintChoice):
  { readonly garage: PaintGarage; readonly inventory: PaintInventory } | null {
  if (!isCarId(car) || (choice !== 'factory' && !isPaintColor(choice))) return null
  const current = getCarPaint(garage, car)
  if (choice === current.equipped) return { garage: garage ?? {}, inventory }
  if (choice === 'factory' || current.owned.includes(choice)) {
    return { inventory, garage: { ...garage, [car]: { ...current, equipped: choice } } }
  }
  const palette: readonly PaintColor[] = CAR_PALETTE[car]
  if (!palette.includes(choice) || inventory[choice] < PAINT_COST) return null
  return {
    inventory: { ...inventory, [choice]: inventory[choice] - PAINT_COST },
    garage: { ...garage, [car]: { owned: [...current.owned, choice], equipped: choice } },
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** An equipped paid paint must have been purchased for this exact car. */
export function decodePaintGarage(value: unknown): PaintGarage | null {
  if (!object(value)) return null
  const garage: Partial<Record<CarId, CarPaint>> = {}
  for (const [car, paint] of Object.entries(value)) {
    if (!isCarId(car) || !object(paint) || !Array.isArray(paint.owned) ||
        paint.owned.length > Object.keys(PAINT_COLORS).length || !paint.owned.every(isPaintColor) ||
        new Set(paint.owned).size !== paint.owned.length) return null
    const equipped = paint.equipped
    if (equipped !== 'factory' && (!isPaintColor(equipped) || !paint.owned.includes(equipped))) return null
    garage[car] = { owned: paint.owned, equipped }
  }
  return garage
}
