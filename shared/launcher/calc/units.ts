// The units the calculator knows, by every name they may be typed as. Its
// own list, since the engine's names are case-sensitive in ways nobody types
// ("mb" is a millibit to it). No imports, so main, the launcher page and the
// unit tests all load it.

export interface CalcUnit {
  /** The engine's name for it. */
  name: string;
  /** As it is shown. */
  label: string;
}

/** Engine name, label, then the names it goes by, in lower case. */
const UNITS: [name: string, label: string, ...names: string[]][] = [
  // Length
  ['nm', 'nm', 'nanometer', 'nanometers', 'nanometre', 'nanometres'],
  ['um', 'µm', 'µm', 'μm', 'micron', 'microns', 'micrometer', 'micrometers'],
  ['mm', 'mm', 'millimeter', 'millimeters', 'millimetre', 'millimetres'],
  ['cm', 'cm', 'centimeter', 'centimeters', 'centimetre', 'centimetres'],
  ['m', 'm', 'meter', 'meters', 'metre', 'metres'],
  ['km', 'km', 'kms', 'kilometer', 'kilometers', 'kilometre', 'kilometres'],
  ['inch', 'in', 'in', 'inches'],
  ['ft', 'ft', 'foot', 'feet'],
  ['yd', 'yd', 'yds', 'yard', 'yards'],
  ['mi', 'mi', 'mile', 'miles'],
  ['nmi', 'nmi', 'nauticalmile', 'nauticalmiles'],
  // Weight
  ['mg', 'mg', 'milligram', 'milligrams'],
  ['g', 'g', 'gram', 'grams'],
  ['kg', 'kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms'],
  ['tonne', 't', 't', 'tonnes', 'metricton', 'metrictons'],
  ['ton', 'US tons', 'tons'],
  ['lb', 'lb', 'lbs', 'pound', 'pounds'],
  ['oz', 'oz', 'ounce', 'ounces'],
  ['stone', 'st', 'st', 'stones'],
  // Volume (US)
  ['ml', 'ml', 'milliliter', 'milliliters', 'millilitre', 'millilitres'],
  ['cl', 'cl', 'centiliter', 'centiliters', 'centilitre', 'centilitres'],
  ['l', 'l', 'liter', 'liters', 'litre', 'litres'],
  ['gallon', 'gal', 'gal', 'gallons'],
  ['quart', 'qt', 'qt', 'quarts'],
  ['pint', 'pt', 'pt', 'pints'],
  ['cup', 'cups', 'cups'],
  ['floz', 'fl oz', 'fluidounce', 'fluidounces'],
  ['tablespoon', 'tbsp', 'tbsp', 'tablespoons'],
  ['teaspoon', 'tsp', 'tsp', 'teaspoons'],
  // Area
  ['sqm', 'm²', 'squaremeter', 'squaremeters', 'squaremetre', 'squaremetres'],
  ['sqkm', 'km²', 'squarekilometer', 'squarekilometers'],
  ['sqft', 'ft²', 'squarefoot', 'squarefeet'],
  ['sqin', 'in²', 'squareinch', 'squareinches'],
  ['sqyd', 'yd²', 'squareyard', 'squareyards'],
  ['sqmi', 'mi²', 'squaremile', 'squaremiles'],
  ['acre', 'acres', 'acres'],
  ['hectare', 'ha', 'ha', 'hectares'],
  // Time
  ['ms', 'ms', 'millisecond', 'milliseconds', 'msec'],
  ['s', 's', 'sec', 'secs', 'second', 'seconds'],
  ['minute', 'min', 'min', 'mins', 'minutes'],
  ['hour', 'h', 'h', 'hr', 'hrs', 'hours'],
  ['day', 'days', 'd', 'days'],
  ['week', 'weeks', 'wk', 'wks', 'weeks'],
  ['month', 'months', 'months'],
  ['year', 'years', 'yr', 'yrs', 'years'],
  // Speed
  ['kph', 'km/h', 'kmh', 'kmph'],
  ['mph', 'mph'],
  ['knot', 'kn', 'kn', 'kt', 'kts', 'knots'],
  // Data: in thousands, as macOS and every disk count it
  ['b', 'bit', 'bit', 'bits'],
  ['B', 'B', 'byte', 'bytes'],
  ['kB', 'KB', 'kilobyte', 'kilobytes'],
  ['MB', 'MB', 'megabyte', 'megabytes'],
  ['GB', 'GB', 'gigabyte', 'gigabytes'],
  ['TB', 'TB', 'terabyte', 'terabytes'],
  ['PB', 'PB', 'petabyte', 'petabytes'],
  ['KiB', 'KiB', 'kib', 'kibibyte', 'kibibytes'],
  ['MiB', 'MiB', 'mib', 'mebibyte', 'mebibytes'],
  ['GiB', 'GiB', 'gib', 'gibibyte', 'gibibytes'],
  ['TiB', 'TiB', 'tib', 'tebibyte', 'tebibytes'],
  ['kb', 'Kbit', 'kbit', 'kbits', 'kilobit', 'kilobits'],
  ['Mb', 'Mbit', 'mbit', 'mbits', 'megabit', 'megabits'],
  ['Gb', 'Gbit', 'gbit', 'gbits', 'gigabit', 'gigabits'],
  ['kbps', 'Kbps', 'kbps'],
  ['mbps', 'Mbps', 'mbps'],
  ['gbps', 'Gbps', 'gbps'],
  // Angle
  ['deg', '°', '°', 'degree', 'degrees'],
  ['rad', 'rad', 'radian', 'radians'],
  // Power, energy, force, pressure, frequency
  ['W', 'W', 'watt', 'watts'],
  ['kW', 'kW', 'kilowatt', 'kilowatts'],
  ['MW', 'MW', 'megawatt', 'megawatts'],
  ['hp', 'hp', 'horsepower'],
  ['J', 'J', 'joule', 'joules'],
  ['kJ', 'kJ', 'kilojoule', 'kilojoules'],
  ['cal', 'cal', 'calorie', 'calories'],
  ['kcal', 'kcal', 'kilocalorie', 'kilocalories'],
  ['Wh', 'Wh', 'watthour', 'watthours'],
  ['kWh', 'kWh', 'kilowatthour', 'kilowatthours'],
  ['BTU', 'BTU', 'btus'],
  ['N', 'N', 'newton', 'newtons'],
  ['Pa', 'Pa', 'pascal', 'pascals'],
  ['kPa', 'kPa', 'kilopascal', 'kilopascals'],
  ['bar', 'bar', 'bars'],
  ['psi', 'psi'],
  ['atm', 'atm', 'atmosphere', 'atmospheres'],
  ['mmHg', 'mmHg'],
  ['Hz', 'Hz', 'hertz'],
  ['kHz', 'kHz', 'kilohertz'],
  ['MHz', 'MHz', 'megahertz'],
  ['GHz', 'GHz', 'gigahertz'],
];

/** Each unit's name in full, plural and in Title Case, as a card shows it
 *  under an amount, by its engine name. Every unit above has one. */
const FULL_NAMES: Record<string, string> = {
  nm: 'Nanometers',
  um: 'Micrometers',
  mm: 'Millimeters',
  cm: 'Centimeters',
  m: 'Meters',
  km: 'Kilometers',
  inch: 'Inches',
  ft: 'Feet',
  yd: 'Yards',
  mi: 'Miles',
  nmi: 'Nautical Miles',
  mg: 'Milligrams',
  g: 'Grams',
  kg: 'Kilograms',
  tonne: 'Tonnes',
  ton: 'US Tons',
  lb: 'Pounds',
  oz: 'Ounces',
  stone: 'Stone',
  ml: 'Milliliters',
  cl: 'Centiliters',
  l: 'Liters',
  gallon: 'Gallons',
  quart: 'Quarts',
  pint: 'Pints',
  cup: 'Cups',
  floz: 'Fluid Ounces',
  tablespoon: 'Tablespoons',
  teaspoon: 'Teaspoons',
  sqm: 'Square Meters',
  sqkm: 'Square Kilometers',
  sqft: 'Square Feet',
  sqin: 'Square Inches',
  sqyd: 'Square Yards',
  sqmi: 'Square Miles',
  acre: 'Acres',
  hectare: 'Hectares',
  ms: 'Milliseconds',
  s: 'Seconds',
  minute: 'Minutes',
  hour: 'Hours',
  day: 'Days',
  week: 'Weeks',
  month: 'Months',
  year: 'Years',
  kph: 'Kilometers per Hour',
  mph: 'Miles per Hour',
  knot: 'Knots',
  b: 'Bits',
  B: 'Bytes',
  kB: 'Kilobytes',
  MB: 'Megabytes',
  GB: 'Gigabytes',
  TB: 'Terabytes',
  PB: 'Petabytes',
  KiB: 'Kibibytes',
  MiB: 'Mebibytes',
  GiB: 'Gibibytes',
  TiB: 'Tebibytes',
  kb: 'Kilobits',
  Mb: 'Megabits',
  Gb: 'Gigabits',
  kbps: 'Kilobits per Second',
  mbps: 'Megabits per Second',
  gbps: 'Gigabits per Second',
  deg: 'Degrees',
  rad: 'Radians',
  W: 'Watts',
  kW: 'Kilowatts',
  MW: 'Megawatts',
  hp: 'Horsepower',
  J: 'Joules',
  kJ: 'Kilojoules',
  cal: 'Calories',
  kcal: 'Kilocalories',
  Wh: 'Watt Hours',
  kWh: 'Kilowatt Hours',
  BTU: 'British Thermal Units',
  N: 'Newtons',
  Pa: 'Pascals',
  kPa: 'Kilopascals',
  bar: 'Bars',
  psi: 'Pounds per Square Inch',
  atm: 'Atmospheres',
  mmHg: 'Millimeters of Mercury',
  Hz: 'Hertz',
  kHz: 'Kilohertz',
  MHz: 'Megahertz',
  GHz: 'Gigahertz',
};

/** Units the engine lacks, and what they are to it. */
export const EXTRA_UNITS: [name: string, definition: string][] = [
  ['nmi', '1852 m'],
  ['mph', '1 mi/hour'],
  ['kph', '1 km/hour'],
  ['knot', '1852 m/hour'],
  ['cal', '4.184 J'],
  ['kcal', '4184 J'],
  ['sqm', '1 m^2'],
  ['sqkm', '1 km^2'],
  ['kbps', '1 kb/s'],
  ['mbps', '1 Mb/s'],
  ['gbps', '1 Gb/s'],
];

/** Where capitals tell two units apart: as typed, exactly. */
const EXACT: Record<string, string> = {
  Mb: 'Mb',
  Gb: 'Gb',
  Kb: 'kb',
  b: 'b',
};

const byName = new Map<string, CalcUnit>();
const labels = new Map<string, string>();
for (const [name, label, ...names] of UNITS) {
  const unit = { name, label };
  labels.set(name, label);
  for (const alias of [name.toLowerCase(), ...names]) {
    // The first to take a name keeps it: "mb" is megabytes, not megabits.
    if (!byName.has(alias)) byName.set(alias, unit);
  }
}
/** Engine names by label, exactly as shown: the first to take a label keeps
 *  it. */
const byLabel = new Map<string, string>();
for (const [name, label] of UNITS) {
  if (!byLabel.has(label)) byLabel.set(label, name);
}
const byEngineName = new Map(
  UNITS.map(([name, label]) => [name, { name, label }]),
);

/** The unit a word names, if it does. */
export function unitOf(word: string): CalcUnit | undefined {
  const exact = Object.hasOwn(EXACT, word)
    ? byEngineName.get(EXACT[word])
    : undefined;
  return exact ?? byName.get(word.toLowerCase());
}

/** How one of the engine's units is shown. */
export const labelOfUnit = (name: string) => labels.get(name) ?? name;

/** A unit's name in full ("Feet", "Square Meters"), by its engine name;
 *  undefined for a name that is no unit. */
export const fullNameOfUnit = (name: string): string | undefined =>
  Object.hasOwn(FULL_NAMES, name) ? FULL_NAMES[name] : undefined;

/** The name in full of a unit or temperature as an answer shows it ("ft",
 *  "m²", "fl oz", "°C"); undefined for anything else. */
export function fullNameOfLabel(label: string): string | undefined {
  if (label === '°C' || label === '°F' || label === 'K') {
    const scale = label === 'K' ? 'K' : label.slice(1);
    return TEMPERATURE_NAMES[scale as Temperature];
  }
  const name = byLabel.get(label);
  return name === undefined ? undefined : fullNameOfUnit(name);
}

/** Every engine name a calculation may use. */
export const unitNames: ReadonlySet<string> = new Set(byEngineName.keys());

export type Temperature = 'C' | 'F' | 'K';

const TEMPERATURES: Record<string, Temperature> = {
  c: 'C',
  '°c': 'C',
  degc: 'C',
  celsius: 'C',
  centigrade: 'C',
  f: 'F',
  '°f': 'F',
  degf: 'F',
  fahrenheit: 'F',
  k: 'K',
  kelvin: 'K',
  kelvins: 'K',
};

/** Each scale's name in full, as a card shows it. */
export const TEMPERATURE_NAMES: Record<Temperature, string> = {
  C: 'Degrees Celsius',
  F: 'Degrees Fahrenheit',
  K: 'Kelvin',
};

/** The temperature scale a word names. They are no ordinary units: each has
 *  its own zero. */
export const temperatureOf = (word: string): Temperature | undefined =>
  TEMPERATURES[word.toLowerCase()];
