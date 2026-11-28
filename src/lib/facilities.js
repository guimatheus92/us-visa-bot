// Names must be plain ASCII letters and spaces: the dashboard reads "Name(id)=..." with [A-Za-z ]+
export const FACILITY_NAMES = {
  br: {
    '54': 'Brasilia',
    '55': 'Rio de Janeiro',
    '56': 'Sao Paulo',
    '57': 'Recife',
    '128': 'Porto Alegre',
  },
  ca: {
    '89': 'Calgary',
    '90': 'Halifax',
    '91': 'Montreal',
    '92': 'Ottawa',
    '93': 'Quebec City',
    '94': 'Toronto',
    '95': 'Vancouver',
  },
};

// ASC (biometrics, "CASV" in Brazil) locations. Kept apart from the consulates: every
// consulate becomes a choice in the dashboard's settings and a city in its tables.
export const ASC_FACILITY_NAMES = {
  br: {
    '58': 'Brasilia ASC',
    '59': 'Rio de Janeiro ASC',
    '60': 'Sao Paulo ASC Unidade Vila Mariana',
  },
};

export function facilityName(countryCode, id) {
  return FACILITY_NAMES[countryCode]?.[String(id)] || `#${id}`;
}

export function ascFacilityName(countryCode, id) {
  return ASC_FACILITY_NAMES[countryCode]?.[String(id)] || `ASC #${id}`;
}
