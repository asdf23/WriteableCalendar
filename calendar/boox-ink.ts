import ICAL from 'ical.js';

type IcalComponent = InstanceType<typeof ICAL.Component>;
type IcalBinary = InstanceType<typeof ICAL.Binary>;

export type PageInk = {
  month: string;
  strokes: { id: string; tool: string; samples: number[] }[];
  deletedStrokeIds?: string[];
};

export const monthProperty = 'x-boox-landscape-month';
export const deletionProperty = 'x-boox-deleted-stroke';
const documentProperty = 'x-boox-calendar-id';
const identityPattern = /^[a-z0-9-]{1,80}$/i;

export function calendarId(calendar: IcalComponent) {
  const value = calendar.getFirstPropertyValue(documentProperty);
  return typeof value === 'string' && identityPattern.test(value) ? value : null;
}

export function readInk(calendar: IcalComponent): PageInk[] {
  return calendar.getAllSubcomponents('vjournal').filter((journal) => journal.hasProperty(monthProperty))
    .map((journal) => {
      const month = journal.getFirstPropertyValue(monthProperty);
      const attachment = journal.getFirstPropertyValue('attach') as IcalBinary | null;
      if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !attachment?.decodeValue) {
        throw new Error('Invalid BOOX handwriting page.');
      }
      const strokes = JSON.parse(attachment.decodeValue()) as PageInk['strokes'];
      if (!Array.isArray(strokes) || strokes.some((stroke) => !stroke
        || typeof stroke.id !== 'string' || !identityPattern.test(stroke.id)
        || !['pen', 'eraser', 'mouse', 'finger'].includes(stroke.tool)
        || !Array.isArray(stroke.samples) || !stroke.samples.length || stroke.samples.length % 4 !== 0
        || !stroke.samples.every(Number.isFinite))) {
        throw new Error('Invalid BOOX handwriting strokes.');
      }
      const deletedStrokeIds = journal.getAllProperties(deletionProperty).map(property => property.getFirstValue());
      if (deletedStrokeIds.some(id => typeof id !== 'string' || !identityPattern.test(id))) {
        throw new Error('Invalid BOOX handwriting deletions.');
      }
      const deleted = new Set(deletedStrokeIds as string[]);
      return { month, strokes: strokes.filter(stroke => !deleted.has(stroke.id)),
        ...(deleted.size ? { deletedStrokeIds: [...deleted] } : {}) };
    });
}

export function writeCalendar(source: IcalComponent, id: string, ink: PageInk[]) {
  // Copy the root lists so updating the export cannot mutate the open calendar.
  // The retained components are serialized as-is, without folding and reparsing old ink.
  const calendar = new ICAL.Component([
    source.name,
    source.getAllProperties().filter((property) => property.name !== documentProperty).map((property) => property.toJSON()),
    source.getAllSubcomponents().filter((component) => component.name !== 'vjournal'
      || (!component.hasProperty(monthProperty) && !component.hasProperty('x-drawable-page')))
      .map((component) => component.toJSON()),
  ]);
  calendar.updatePropertyWithValue(documentProperty, id);
  for (const page of ink) {
    if (page.strokes.length || page.deletedStrokeIds?.length) calendar.addSubcomponent(writeInkJournal(page, `${id}-${page.month}@boox-calendar`));
  }
  return `${calendar.toString()}\r\n`;
}

export function writeInkJournal(page: PageInk, uid: string) {
  const journal = new ICAL.Component('vjournal');
  journal.addPropertyWithValue('uid', uid);
  journal.addPropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
  journal.addPropertyWithValue('dtstart', ICAL.Time.fromDateString(`${page.month}-01`));
  journal.addPropertyWithValue('summary', 'BOOX landscape handwriting');
  const deleted = new Set(page.deletedStrokeIds);
  for (const id of deleted) journal.addPropertyWithValue(deletionProperty, id);
  journal.addPropertyWithValue(monthProperty, page.month);
  const binary = new ICAL.Binary('');
  // The payload contains ASCII identifiers, tool names and numbers.
  binary.setEncodedValue(JSON.stringify(page.strokes.filter(stroke => !deleted.has(stroke.id))));
  const attachment = new ICAL.Property('attach');
  attachment.setParameter('fmttype', 'application/json');
  attachment.setParameter('encoding', 'BASE64');
  attachment.setValue(binary);
  journal.addProperty(attachment);
  return journal;
}
