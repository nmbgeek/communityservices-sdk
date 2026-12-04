import {createCatalogWriteLabelResolver,flattenQuestions,type WellSkyClient} from '@choiceapps/communityservices-sdk';
import {createEnrollmentWorkflow,type EnrollmentCatalogReader,type EnrollmentWorkflowOptions,type EnrollmentWorkflowDiscovery,type ExitWorkflowDiscovery} from '@choiceapps/communityservices-sdk/browser';

/** Standalone encoders can discover exact labels before any option has been answered. */
export async function discoverLabels(api:WellSkyClient,enrollmentSession:EnrollmentCatalogReader,input:{clientId:number;assessmentCode:string}){
 const definition=await api.assessments.getDefinition(input);
 const optionIds=[...new Set(flattenQuestions(definition.questions).filter(({question})=>question.questionType==='lookup').flatMap(({question})=>question.options.map(o=>o.id)))];
 const catalog=await enrollmentSession.readPicklistOptions({clientId:input.clientId,optionIds});
 return {definition,writeLabel:createCatalogWriteLabelResolver(definition,catalog)};
}

/** Built-in enrollment sessions discover labels automatically when writeLabel is omitted. */
export function automaticWorkflow(options:Omit<EnrollmentWorkflowOptions,'writeLabel'|'yesNoWrites'|'enrollmentSession'>&{enrollmentSession:EnrollmentCatalogReader}){
 return createEnrollmentWorkflow(options);
}

/** Resume older hash-only journals using discovery snapshots saved by the application. */
export function workflowWithArchivedForms(options: EnrollmentWorkflowOptions, archive: {
 getByHash(schemaHash: string, exitSchemaHash?: string): Promise<EnrollmentWorkflowDiscovery | ExitWorkflowDiscovery | undefined>;
}) {
 return createEnrollmentWorkflow({...options,
  readLegacyFormSnapshot: ({schemaHash, exitSchemaHash}) => archive.getByHash(schemaHash, exitSchemaHash),
 });
}
