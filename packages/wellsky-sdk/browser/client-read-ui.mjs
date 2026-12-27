import {pageConnection} from './connection.mjs';
import {clientRecordForm} from './client-profile-ui.mjs';
import {validateBirthDate} from './date-of-birth.mjs';
import {readSummaryBirthDate} from './date-of-birth-ui.mjs';
import {decodeMappedResponse} from './gwt-mapped.mjs';
import {buildMappedRequest, buildServiceRpcRequest, decodeGwtHouseholdClientIds, getSessionWire, postGwtRpc} from './gwt-wire.mjs';
import {withPageLock} from './page-lock.mjs';
import {sessionAuthentication, sessionGeneration} from './session-authentication.mjs';

const capabilities = Object.freeze({
  transport:'browser', readOnly:true, requiresRest:false, reviewRequired:true,
  searchClients:true, readIdentity:true, readHouseholdPeers:true,
  dobOnlySearch:false, enrollments:false, assessments:false, writes:false,
});
const limit = 100;
const validId = id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647;
const fail = reason => { throw new ClientReadError(reason); };

export class ClientReadError extends Error {
  constructor(reason) {
    super('Browser client read failed (' + reason + ')');
    this.name = 'ClientReadError';
    this.code = 'CLIENT_READ_FAILED';
    this.reason = reason;
    this.reviewRequired = true;
  }
}

// Only structured, bounded predicates cross the wire. Never interpolate a caller's query.
function criterion(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['firstName','lastName','dob','ssn','ssnLast4'].includes(key))) fail('unsupported');
  const {firstName,lastName,dob,ssn,ssnLast4} = input;
  const clauses = [];
  for (const [field,name] of Object.entries({firstName,lastName})) {
    if (name === undefined) continue;
    if (typeof name !== 'string' || name.length > 255 || !name.trim() || name !== name.trim() ||
        !/^[\p{L}\p{M}\p{N} .,’'-]+$/u.test(name)) fail('invalid-input');
    clauses.push("lower(c." + field + ") = lower('" + name.replaceAll("'","''") + "')");
  }
  if (dob !== undefined) {
    try { validateBirthDate(dob); } catch { fail('invalid-input'); }
  }
  if (ssn !== undefined) {
    if (typeof ssn !== 'string' || !/^[0-9X]{9}$/.test(ssn) || ssn.replaceAll('X','').length < 4) fail('invalid-input');
    clauses.push("c.socSecNo = '" + ssn + "'");
  }
  if (ssnLast4 !== undefined) {
    if (typeof ssnLast4 !== 'string' || !/^\d{4}$/.test(ssnLast4) || !lastName || ssn !== undefined) fail('invalid-input');
    clauses.push("c.socSecNo LIKE '%" + ssnLast4 + "'");
  }
  // Only the client Summary has a verified calendar DOB. Never scan the entire tenant.
  if (!(ssn || ssnLast4 || (firstName && lastName) || (dob && (firstName || lastName)))) fail('unsupported');
  return {
    predicate: clauses.join(' AND '), dob,
    agrees: row => (!firstName || firstName.toLowerCase() === row.firstName.toLowerCase()) &&
      (!lastName || lastName.toLowerCase() === row.lastName.toLowerCase()) &&
      (!ssn || ssn === row.ssn) && (!ssnLast4 || ssnLast4 === row.ssnLast4),
  };
}

function report(listener,stage,status,start) {
  if (!listener) return;
  try { Promise.resolve(listener({stage,status,durationMs:Math.round(performance.now()-start)})).catch(()=>{}); }
  catch { /* Diagnostic listeners cannot change the read. */ }
}

export function createClientReadUi({page,tenant,onDiagnostic}) {
  const connection = pageConnection(page);
  const base = connection.moduleBaseUrl;
  const form = clientRecordForm(page);
  const checkTenant = () => {
    const url = new URL(page.url());
    if (tenant !== connection.tenant || url.origin + url.pathname !== base + 'index.html') fail('tenant-mismatch');
  };
  checkTenant();

  async function run(stage,work) {
    const start = performance.now();
    try {
      const result = await withPageLock(page,async()=>{
        const generation = sessionGeneration(page);
        let denied;
        const observe = response => {
          if (!response.url().startsWith(base)) return;
          if (response.status() === 401) denied = 'session-interrupted';
          if (response.status() === 403) denied = 'unauthorized';
        };
        async function guard(clientId) {
          checkTenant();
          if (denied) fail(denied);
          if (sessionGeneration(page) !== generation || await sessionAuthentication(page)?.isExpired() ||
              await page.locator('[id="formfield-login"]:visible, [id="formfield-password"]:visible').count()) fail('session-interrupted');
          if (await page.getByText(/^(?:access denied|permission denied|you (?:do not|don't) have permission|unauthorized)\b/i).first().isVisible()) fail('unauthorized');
          if (clientId !== undefined) {
            const headings = (await page.locator('body').innerText()).match(/Client - \(\d+\)/g);
            if (headings?.length !== 1 || headings[0] !== 'Client - (' + clientId + ')') fail('ambiguous');
          }
        }
        async function rpc(build) {
          await guard();
          const wire = getSessionWire(page,base);
          if (!wire) fail('unavailable');
          if (wire.headers['x-gwt-module-base'] !== base) fail('tenant-mismatch');
          const {status,body} = await postGwtRpc(page,build(wire));
          await guard();
          if (status === 401) fail('session-interrupted');
          if (status === 403 || /^\/\/EX.*(?:permission|accessdenied|unauthorized|securityexception)/i.test(body)) fail('unauthorized');
          if (status !== 200 || !body || body.startsWith('//EX')) fail('unavailable');
          if (!body.startsWith('//OK[')) fail('incomplete');
          return body;
        }
        async function activeIds(predicate) {
          const query = 'SELECT c.clientId AS clientId, c.active AS active FROM SpClient AS c WHERE c.active = TRUE AND (' + predicate + ') ORDER BY c.clientId';
          const ids = [];
          let total;
          do {
            const body = await rpc(wire=>buildMappedRequest(base,wire,query,25,ids.length));
            let data;
            try { data = decodeMappedResponse(body,ids.length,{verifyLastRow:true}); } catch { fail('incomplete'); }
            if (data.total > limit || data.rows.length > 25) fail('truncated');
            if (total !== undefined && data.total !== total) fail('ambiguous');
            total = data.total;
            if (total && !data.rows.length) fail('incomplete');
            for (const row of data.rows) {
              if (!validId(row?.clientId) || row.active !== true) fail('incomplete');
              if (row.clientId <= ids.at(-1)) fail('ambiguous');
              ids.push(row.clientId);
            }
          } while (ids.length < total);
          return ids;
        }
        async function requireActive(ids) {
          if (!ids.every(validId)) fail('invalid-input');
          if (ids.length > limit) fail('truncated');
          const found = await activeIds('c.clientId IN (' + ids.join(',') + ')');
          if (found.length !== ids.length || found.some((id,i)=>id !== ids[i])) fail('incomplete');
        }
        async function identity(clientId) {
          // Never use mapped profile fields as a substitute for the operator's visible form.
          await guard();
          await form.navigate(clientId);
          await guard(clientId);
          await page.getByRole('tab',{name:'Summary',exact:true}).click();
          await form.ready();
          const date = page.getByText('Date of Birth',{exact:true});
          if (!await date.isVisible() || !await date.locator('xpath=ancestor-or-self::td[1]/following-sibling::td[1]').isVisible()) fail('incomplete');
          const dob = await readSummaryBirthDate(page);
          await guard(clientId);
          try {
            await form.openRecord();
            await guard(clientId);
            const {values} = await form.read({visibleOnly:true});
            const {firstName,middleName,lastName,suffix,socSecNo:ssn,ssnDataQuality,veteranStatus} = values;
            if (ssn && !/^[0-9X]{9}$/.test(ssn)) fail('incomplete');
            await guard(clientId);
            return {clientId,firstName,middleName,lastName,suffix,dob,ssn,ssnDataQuality,veteranStatus,
              ssnLast4:/\d{4}$/.test(ssn) ? ssn.slice(-4) : null};
          } finally { checkTenant(); await form.cancel(); }
        }
        page.on('response',observe);
        try {
          await guard();
          if (await page.locator('[role=dialog]:visible').count()) fail('ambiguous');
          const data = await work({guard,rpc,activeIds,requireActive,identity});
          await guard();
          return {transport:'browser',reviewRequired:true,...data};
        } catch (error) {
          await guard();
          throw error;
        } finally { page.off('response',observe); }
      },{authentication:false}); // No automatic login, password recovery or replay on a read failure.
      report(onDiagnostic,stage,result.status,start);
      return result;
    } catch (error) {
      const safe = error instanceof ClientReadError ? error : new ClientReadError('unavailable');
      report(onDiagnostic,stage,safe.reason,start);
      throw safe;
    }
  }

  const searchClients = input => run('search',async({activeIds,identity})=>{
    const queries = Array.isArray(input) ? input : [input];
    if (!queries.length || queries.length > 32) fail('invalid-input');
    const criteria = Array.from(queries,criterion);
    const byId = new Map();
    for (const filter of criteria) {
      for (const id of await activeIds(filter.predicate)) {
        if (!byId.has(id)) byId.set(id,[]);
        byId.get(id).push(filter);
        if (byId.size > limit) fail('truncated');
      }
    }
    const candidates = [];
    for (const [id,filters] of byId) {
      const row = await identity(id);
      if (filters.some(filter=>!filter.agrees(row))) fail('ambiguous');
      if (filters.some(filter=>!filter.dob || filter.dob === row.dob)) candidates.push(row);
      else if (!row.dob) fail('incomplete');
    }
    return {status:candidates.length ? 'candidates' : 'empty',candidates};
  });

  const readIdentity = clientId => run('identity',async({requireActive,identity})=>{
    await requireActive([clientId]);
    return {status:'found',identity:await identity(clientId)};
  });

  const readHouseholdPeers = clientId => run('household',async({guard,requireActive,rpc})=>{
    if (!validId(clientId)) fail('invalid-input');
    await form.navigate(clientId);
    await guard(clientId);
    await page.getByRole('tab',{name:'Households',exact:true}).click();
    await page.getByRole('button',{name:'Search Existing Households',exact:true}).waitFor();
    await form.ready();
    await guard(clientId);
    const body = await rpc(wire=>buildServiceRpcRequest(base,wire,'HouseholdService','getCurrentClientHouseholds',['I','Z'],[clientId,1]));
    let current;
    try { current = decodeGwtHouseholdClientIds(body,clientId,{strict:true}); } catch { fail('incomplete'); }
    const empty = await page.getByText('This Client is not currently a member of any Households.',{exact:true}).isVisible();
    if (empty === current.hasHouseholds) fail('ambiguous');
    if (!empty) {
      for (const id of current.clientIds) {
        const label = page.getByText(new RegExp('^\\(' + id + '\\)\\s')).filter({visible:true});
        if (!await label.count()) fail('incomplete');
      }
    }
    await requireActive(current.clientIds);
    await guard(clientId);
    const clientIds = current.clientIds.filter(id=>id !== clientId);
    return {status:clientIds.length ? 'found' : 'empty',clientIds};
  });

  return Object.freeze({connection,capabilities,searchClients,readIdentity,readHouseholdPeers});
}
