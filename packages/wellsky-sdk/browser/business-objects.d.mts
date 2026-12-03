import type {Page} from 'playwright-core';

export class BusinessObjectsError extends Error {
  constructor(code: BusinessObjectsError['code'], message: string, options?: ErrorOptions);
  readonly code: 'BI_INBOX_UNAVAILABLE' | 'BI_DOWNLOAD_FAILED';
}
export type BusinessObjectsDownload =
  | {title: string; status: 'downloaded'; deliveryTitle: string; filename: string; bytes: Uint8Array}
  | {title: string; status: 'missing'}
  | {title: string; status: 'failed'; error: BusinessObjectsError};

export function createBusinessObjectsInbox(options: {page: Page}): {
  listReports(): Promise<string[]>;
  downloadReports(titles: readonly string[]): Promise<BusinessObjectsDownload[]>;
};
