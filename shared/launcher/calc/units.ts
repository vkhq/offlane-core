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

/** The temperature scale a word names. They are no ordinary units: each has
 *  its own zero. */
export const temperatureOf = (word: string): Temperature | undefined =>
  TEMPERATURES[word.toLowerCase()];
