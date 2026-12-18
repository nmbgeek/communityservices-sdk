// Reproduced in a sandbox tenant on 2026-12-18 (HUD 4.14 PATH Funded Services). See docs/session-mode.md for evidence.
const serviceTypes=[
  "Re-engagement",
  "Screening",
  "Clinical assessment",
  "Habilitation/rehabilitation",
  "Community Mental Health",
  "Substance Use Treatment",
  "Case management",
  "Residential supportive services",
  "Housing minor renovation",
  "Housing moving assistance",
  "Housing eligibility determination",
  "Security deposits",
  "One-time for eviction prevention"
];

/** Verified HUD 4.14 PATH Funded Services form contract (static annual HUD Data Standard list, zero runtime lookups).
 * Return a copy so callers cannot mutate validation rules. */
export function getPathServiceRules({typeOfPathFundedService}={}) {
  if(typeOfPathFundedService!==undefined&&!serviceTypes.includes(typeOfPathFundedService))throw Error('Unknown Type of PATH FUNDED Service Provided');
  return structuredClone({verifiedOn:'2026-12-18',serviceTypes,fields:[
    {key:'typeOfPathFundedService',label:'Type of PATH FUNDED Service Provided',control:'select',visible:true,required:false,options:serviceTypes,transport:'rest'},
  ]});
}

/** Reject invalid PATH service fields or picklist values before any row is reserved. */
export function validatePathInformation(info) {
  if(info===undefined)return;
  if(!info||typeof info!=='object'||Array.isArray(info))throw Error('PATH information must be an object');
  const rules=getPathServiceRules(info);
  for(const [key,value] of Object.entries(info)){
    const field=rules.fields.find(f=>f.key===key);
    if(!field)throw Error(`Unsupported PATH field: ${key}`);
    if(field.options&&!field.options.includes(value))throw Error(`Invalid ${field.label}`);
  }
}

/** Read visible PATH controls from the Service View DOM. */
export async function readPathInformation(page) {
  const fields=getPathServiceRules().fields;
  return page.evaluate(fields=>{
    const values={};
    for(const field of fields){
      const matches=[...document.querySelectorAll('input,select,textarea')].filter(e=>{
        const owner=e.closest('[aria-label],[aria-labelledby]');
        const label=owner?.getAttribute('aria-label')??owner?.getAttribute('aria-labelledby')?.split(/\s+/).map(id=>document.getElementById(id)?.textContent).join(' ').trim();
        return e.getClientRects().length&&label===field.label;
      });
      if(matches.length>1)throw Error('Ambiguous PATH control');
      if(!matches.length)continue;
      const value=matches[0].value;
      if(value&&value!=='-Select-')values[field.key]=value;
    }
    return values;
  },fields);
}
