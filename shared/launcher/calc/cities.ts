// Places by name, and the time zone each keeps. No Electron, Node or React
// imports. A zone's names are separated by commas; other names for the same
// place follow it after slashes.
import { normalize } from '../normalize';

const ZONES: Record<string, string> = {
  // Europe
  'Europe/London':
    'London/ldn, Manchester, Birmingham, Edinburgh, Glasgow, Liverpool, Leeds, Bristol, Cardiff, Belfast, United Kingdom/uk/britain/england/scotland/wales, BST',
  'Europe/Dublin': 'Dublin, Ireland',
  'Europe/Lisbon': 'Lisbon, Porto, Portugal, WET',
  'Europe/Madrid': 'Madrid, Barcelona/bcn, Valencia, Seville, Spain',
  'Europe/Paris': 'Paris, Lyon, Marseille, Toulouse, Nice, France',
  'Europe/Brussels': 'Brussels, Antwerp, Belgium',
  'Europe/Amsterdam':
    'Amsterdam/ams, Rotterdam, The Hague, Netherlands/holland',
  'Europe/Luxembourg': 'Luxembourg',
  'Europe/Berlin':
    'Berlin/ber, Munich/munchen, Hamburg, Frankfurt, Cologne/koln, Stuttgart, Dusseldorf, Leipzig, Germany, CET, CEST',
  'Europe/Zurich': 'Zurich/zrh, Geneva, Basel, Bern, Switzerland',
  'Europe/Vienna': 'Vienna, Austria',
  'Europe/Rome': 'Rome, Milan, Naples, Turin, Florence, Venice, Italy',
  'Europe/Copenhagen': 'Copenhagen, Denmark',
  'Europe/Oslo': 'Oslo, Bergen, Norway',
  'Europe/Stockholm': 'Stockholm, Gothenburg, Malmo, Sweden',
  'Europe/Helsinki': 'Helsinki, Finland, EET',
  'Europe/Tallinn': 'Tallinn, Estonia',
  'Europe/Riga': 'Riga, Latvia',
  'Europe/Vilnius': 'Vilnius, Lithuania',
  'Europe/Warsaw': 'Warsaw, Krakow, Wroclaw, Gdansk, Poland',
  'Europe/Prague': 'Prague, Brno, Czechia/czech republic',
  'Europe/Bratislava': 'Bratislava, Slovakia',
  'Europe/Budapest': 'Budapest, Hungary',
  'Europe/Ljubljana': 'Ljubljana, Slovenia',
  'Europe/Zagreb': 'Zagreb, Split, Croatia',
  'Europe/Belgrade': 'Belgrade, Serbia',
  'Europe/Sarajevo': 'Sarajevo, Bosnia',
  'Europe/Bucharest': 'Bucharest, Romania',
  'Europe/Sofia': 'Sofia, Bulgaria',
  'Europe/Athens': 'Athens, Thessaloniki, Greece',
  'Europe/Istanbul': 'Istanbul, Ankara, Izmir, Turkey',
  'Europe/Kyiv': 'Kyiv/kiev, Lviv, Odesa, Ukraine',
  'Europe/Moscow': 'Moscow, Saint Petersburg/st petersburg, MSK',
  'Europe/Minsk': 'Minsk, Belarus',
  'Europe/Malta': 'Malta, Valletta',
  'Atlantic/Reykjavik': 'Reykjavik, Iceland',
  // North America
  'America/New_York':
    'New York/nyc/ny/new york city, Boston, Washington/washington dc/dc, Philadelphia, Miami, Atlanta, Orlando, Pittsburgh, Charlotte, EST, EDT, ET/eastern/eastern time',
  'America/Detroit': 'Detroit',
  'America/Toronto': 'Toronto, Montreal, Ottawa, Quebec',
  'America/Halifax': 'Halifax, AST',
  'America/St_Johns': "St John's/st johns",
  'America/Chicago':
    'Chicago, Dallas, Houston, Austin, San Antonio, New Orleans, Minneapolis, Nashville, St Louis, Milwaukee, Kansas City, CST, CDT, CT/central/central time',
  'America/Winnipeg': 'Winnipeg',
  'America/Denver':
    'Denver, Salt Lake City, Boulder, Albuquerque, MST, MDT, MT/mountain/mountain time',
  'America/Edmonton': 'Calgary, Edmonton',
  'America/Phoenix': 'Phoenix, Tucson, Arizona',
  'America/Los_Angeles':
    'San Francisco/sf/sfo/san fran, Los Angeles/la/lax, Seattle, San Diego, Portland, Las Vegas/vegas, San Jose, Oakland, Palo Alto, Sacramento, Silicon Valley, California, PST, PDT, PT/pacific/pacific time',
  'America/Vancouver': 'Vancouver, Victoria',
  'America/Anchorage': 'Anchorage, Alaska',
  'Pacific/Honolulu': 'Honolulu, Hawaii',
  'America/Mexico_City': 'Mexico City/cdmx, Guadalajara, Mexico',
  'America/Monterrey': 'Monterrey',
  'America/Tijuana': 'Tijuana',
  'America/Cancun': 'Cancun',
  // Central and South America
  'America/Guatemala': 'Guatemala',
  'America/Costa_Rica': 'Costa Rica',
  'America/Panama': 'Panama',
  'America/Havana': 'Havana, Cuba',
  'America/Jamaica': 'Kingston, Jamaica',
  'America/Puerto_Rico': 'San Juan, Puerto Rico',
  'America/Santo_Domingo': 'Santo Domingo, Dominican Republic',
  'America/Bogota': 'Bogota, Medellin, Colombia',
  'America/Caracas': 'Caracas, Venezuela',
  'America/Guayaquil': 'Quito, Ecuador',
  'America/Lima': 'Lima, Peru',
  'America/La_Paz': 'La Paz, Bolivia',
  'America/Santiago': 'Santiago, Chile',
  'America/Argentina/Buenos_Aires': 'Buenos Aires, Argentina',
  'America/Montevideo': 'Montevideo, Uruguay',
  'America/Asuncion': 'Asuncion, Paraguay',
  'America/Sao_Paulo': 'Sao Paulo, Rio de Janeiro/rio, Brasilia, Brazil',
  // Africa
  'Africa/Cairo': 'Cairo, Alexandria, Egypt',
  'Africa/Casablanca': 'Casablanca, Marrakesh/marrakech, Morocco',
  'Africa/Algiers': 'Algiers, Algeria',
  'Africa/Tunis': 'Tunis, Tunisia',
  'Africa/Lagos': 'Lagos, Abuja, Nigeria',
  'Africa/Accra': 'Accra, Ghana',
  'Africa/Dakar': 'Dakar, Senegal',
  'Africa/Nairobi': 'Nairobi, Kenya',
  'Africa/Addis_Ababa': 'Addis Ababa, Ethiopia',
  'Africa/Kampala': 'Kampala, Uganda',
  'Africa/Dar_es_Salaam': 'Dar es Salaam, Tanzania',
  'Africa/Kigali': 'Kigali, Rwanda',
  'Africa/Johannesburg':
    'Johannesburg/joburg, Cape Town, Durban, Pretoria, South Africa, SAST',
  // Middle East
  'Asia/Jerusalem': 'Jerusalem, Tel Aviv, Israel',
  'Asia/Beirut': 'Beirut, Lebanon',
  'Asia/Amman': 'Amman, Jordan',
  'Asia/Baghdad': 'Baghdad, Iraq',
  'Asia/Riyadh': 'Riyadh, Jeddah, Saudi Arabia',
  'Asia/Kuwait': 'Kuwait',
  'Asia/Qatar': 'Doha, Qatar',
  'Asia/Bahrain': 'Bahrain, Manama',
  'Asia/Dubai': 'Dubai/dxb, Abu Dhabi, United Arab Emirates/uae, GST',
  'Asia/Muscat': 'Muscat, Oman',
  'Asia/Tehran': 'Tehran, Iran',
  // Asia
  'Asia/Tbilisi': 'Tbilisi',
  'Asia/Yerevan': 'Yerevan, Armenia',
  'Asia/Baku': 'Baku, Azerbaijan',
  'Asia/Almaty': 'Almaty, Astana, Kazakhstan',
  'Asia/Tashkent': 'Tashkent, Uzbekistan',
  'Asia/Kabul': 'Kabul, Afghanistan',
  'Asia/Karachi': 'Karachi, Lahore, Islamabad, Pakistan, PKT',
  'Asia/Kolkata':
    'Delhi/new delhi, Mumbai/bombay, Bengaluru/bangalore/blr, Hyderabad, Chennai/madras, Kolkata/calcutta, Pune, Ahmedabad, Jaipur, Lucknow, Gurgaon/gurugram, Noida, Kochi, India, IST',
  'Asia/Colombo': 'Colombo, Sri Lanka',
  'Asia/Kathmandu': 'Kathmandu, Nepal',
  'Asia/Dhaka': 'Dhaka, Bangladesh',
  'Asia/Thimphu': 'Thimphu, Bhutan',
  'Asia/Yangon': 'Yangon, Myanmar',
  'Asia/Bangkok': 'Bangkok/bkk, Chiang Mai, Phuket, Thailand',
  'Asia/Ho_Chi_Minh': 'Ho Chi Minh City/saigon, Hanoi, Vietnam',
  'Asia/Phnom_Penh': 'Phnom Penh, Cambodia',
  'Asia/Jakarta': 'Jakarta',
  'Asia/Makassar': 'Bali, Denpasar',
  'Asia/Kuala_Lumpur': 'Kuala Lumpur/kl, Penang, Malaysia',
  'Asia/Singapore': 'Singapore/sg/sgt',
  'Asia/Manila': 'Manila, Cebu, Philippines',
  'Asia/Hong_Kong': 'Hong Kong/hk/hkt',
  'Asia/Macau': 'Macau',
  'Asia/Taipei': 'Taipei, Taiwan',
  'Asia/Shanghai':
    'Shanghai, Beijing, Shenzhen, Guangzhou, Chengdu, Hangzhou, Wuhan, China',
  'Asia/Ulaanbaatar': 'Ulaanbaatar, Mongolia',
  'Asia/Seoul': 'Seoul, Busan, South Korea/korea, KST',
  'Asia/Tokyo':
    'Tokyo/tyo, Osaka, Kyoto, Yokohama, Nagoya, Sapporo, Japan, JST',
  // Oceania
  'Australia/Perth': 'Perth, AWST',
  'Australia/Adelaide': 'Adelaide',
  'Australia/Darwin': 'Darwin',
  'Australia/Brisbane': 'Brisbane, Gold Coast',
  'Australia/Sydney': 'Sydney/syd, Canberra, AEST, AEDT',
  'Australia/Melbourne': 'Melbourne/melb',
  'Australia/Hobart': 'Hobart',
  'Pacific/Auckland':
    'Auckland, Wellington, Christchurch, New Zealand/nz, NZST, NZDT',
  'Pacific/Fiji': 'Fiji, Suva',
  UTC: 'UTC, GMT, Zulu',
};

export interface Place {
  name: string;
  timeZone: string;
}

const places = new Map<string, Place>();
for (const [timeZone, list] of Object.entries(ZONES)) {
  for (const entry of list.split(', ')) {
    const [name, ...others] = entry.split('/');
    for (const alias of [name, ...others]) {
      places.set(normalize(alias), { name, timeZone });
    }
  }
}

/** Every name a place goes by. */
export const placeNames: ReadonlySet<string> = new Set(places.keys());

/** The place a name is, or an offset: "utc+5:30". */
export function placeOf(text: string): Place | null {
  const name = normalize(text);
  const known = places.get(name);
  if (known) return known;
  const offset = /^(?:utc|gmt)\s*([+-])\s*(\d{1,2})(?::?([0-5]\d))?$/.exec(
    name,
  );
  if (!offset) return null;
  const [, sign, hours, minutes = '00'] = offset;
  if (Number(hours) > 14) return null;
  const at = `${sign}${hours.padStart(2, '0')}:${minutes}`;
  return {
    name: `UTC${sign}${Number(hours)}${minutes === '00' ? '' : `:${minutes}`}`,
    timeZone: at,
  };
}
