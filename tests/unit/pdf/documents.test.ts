import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type Engine,
  type EngineDocument,
  loadEngine,
  openPdf,
} from '../../../main/pdf/worker/engine';
import {
  attached,
  attachments,
  blankAt,
  blankPages,
  cropped,
  crops,
  formChoices,
  formChosen,
  formFields,
  huge,
  labelled,
  labels,
  limited,
  links,
  locked,
  mixedSizes,
  mixedSizesPages,
  notPdf,
  outline,
  pageWords,
  pictureKinds,
  pictures,
  scan,
  secret,
  secretEverywhere,
  secretPlaces,
  signedLooking,
  text,
  truncated,
  truncatedPages,
  turned,
  turns,
  type Mark,
  withForm,
  withLinks,
  withOutline,
} from './documents';

type PDFDocument = InstanceType<Engine['PDFDocument']>;

/** Opens bytes as a PDF, failing the test if they aren't one. */
async function open(bytes: Uint8Array): Promise<PDFDocument> {
  const pdf = (await openPdf(bytes)).asPDF();
  assert.ok(pdf, 'opened as a PDF');
  return pdf;
}

/** The text of every page, one string to a page. */
function pageTexts(document: EngineDocument): string[] {
  return Array.from({ length: document.countPages() }, (_, i) =>
    document.loadPage(i).toStructuredText('').asText().trim(),
  );
}

/** A page's size as seen, in whole points. */
function seenSize(document: EngineDocument, index: number): number[] {
  const [x0, y0, x1, y1] = document.loadPage(index).getBounds();
  return [Math.round(x1 - x0), Math.round(y1 - y0)];
}

/** A small grey picture of a page, as an array of its pixels. */
async function look(document: EngineDocument, index: number) {
  const engine = await loadEngine();
  return document
    .loadPage(index)
    .toPixmap([0.2, 0, 0, 0.2, 0, 0], engine.ColorSpace.DeviceGray, false)
    .getPixels();
}

/** Bookmarks as the engine reads them, cut down to what `Mark` says. */
function marks(
  items: NonNullable<ReturnType<EngineDocument['loadOutline']>>,
): Mark[] {
  return items.map(({ title, page, down }) => ({
    title: title ?? '',
    page: page ?? -1,
    ...(down ? { down: marks(down) } : {}),
  }));
}

/** Every maker of a document that opens, without a password. */
const makers: Record<string, () => Promise<Uint8Array>> = {
  'text(3)': () => text(3),
  mixedSizes,
  turned,
  labelled,
  withOutline,
  withLinks,
  'withForm()': () => withForm(),
  signedLooking,
  'scan(2)': () => scan(2),
  pictures,
  blankPages,
  'limited(owner)': () => limited('owner'),
  truncated,
  'huge(50)': () => huge(50),
  cropped,
  attachments,
  secretEverywhere,
};

describe('test documents', () => {
  test('text(n) has n pages, each saying its number', async () => {
    const document = await open(await text(3));
    assert.deepEqual(pageTexts(document), [1, 2, 3].map(pageWords));
    assert.deepEqual(seenSize(document, 0), [595, 842]);
  });

  test('mixedSizes has a page of each size', async () => {
    const document = await open(await mixedSizes());
    assert.equal(document.countPages(), mixedSizesPages.length);
    mixedSizesPages.forEach((size, i) =>
      assert.deepEqual(seenSize(document, i), size),
    );
  });

  test('turned has a page turned each way', async () => {
    const document = await open(await turned());
    turns.forEach((turn, i) => {
      const rotate = document.findPage(i).get('Rotate');
      assert.equal(rotate.isNull() ? 0 : rotate.asNumber(), turn);
      assert.deepEqual(
        seenSize(document, i),
        turn % 180 ? [842, 595] : [595, 842],
      );
    });
  });

  test('labelled has roman labels, then from 1', async () => {
    const document = await open(await labelled());
    assert.deepEqual(
      labels.map((_, i) => document.loadPage(i).getLabel()),
      labels,
    );
  });

  test('withOutline has bookmarks two levels deep', async () => {
    const document = await open(await withOutline());
    assert.deepEqual(marks(document.loadOutline() ?? []), outline);
  });

  test('withLinks links inside, to the web, to mail and to a script', async () => {
    const document = await open(await withLinks());
    const found = document.loadPage(0).getLinks();
    assert.deepEqual(
      found.map((link) => link.getURI()),
      Object.values(links),
    );
    assert.equal(document.resolveLink(found[0]), 2);
    assert.equal(found[0].isExternal(), false);
    assert.equal(found[1].isExternal(), true);
  });

  test('withForm has a text field, a tick, a choice and a signature', async () => {
    const document = await open(await withForm('Order'));
    const names = formFields('Order');
    const widgets = document.loadPage(0).getWidgets();
    const byName = new Map(widgets.map((w) => [w.getName(), w]));
    assert.deepEqual([...byName.keys()].sort(), Object.values(names).sort());

    const field = (name: string) => {
      const widget = byName.get(name);
      assert.ok(widget, name);
      return widget;
    };
    assert.equal(field(names.text).getFieldType(), 'text');
    assert.equal(field(names.text).getValue(), 'Typed before');
    assert.equal(field(names.tick).getFieldType(), 'checkbox');
    assert.equal(field(names.tick).getValue(), 'Yes');
    assert.equal(field(names.choice).getFieldType(), 'combobox');
    assert.deepEqual(field(names.choice).getOptions(), formChoices);
    assert.equal(field(names.choice).getValue(), formChosen);
    assert.equal(field(names.signature).getFieldType(), 'signature');
    assert.ok(field(names.signature).getObject().get('V').isNull());
  });

  test('two forms made with different names share no field name', async () => {
    const a = Object.values(formFields('A'));
    const b = new Set(Object.values(formFields('B')));
    assert.ok(a.every((name) => !b.has(name)));
  });

  test('signedLooking holds a signature', async () => {
    const document = await open(await signedLooking());
    const [widget] = document.loadPage(0).getWidgets();
    assert.equal(widget.getFieldType(), 'signature');
    const value = widget.getObject().get('V');
    assert.equal(value.get('Type').asName(), 'Sig');
    assert.equal(value.get('SubFilter').asName(), 'adbe.pkcs7.detached');
    const form = document.getTrailer().get('Root', 'AcroForm');
    assert.equal(form.get('SigFlags').asNumber(), 3);
  });

  test('scan(n) has n pages that are each one JPEG and no text', async () => {
    const document = await open(await scan(2));
    assert.equal(document.countPages(), 2);
    for (let i = 0; i < 2; i++) {
      const picture = document.findPage(i).get('Resources', 'XObject', 'Im0');
      assert.equal(picture.get('Filter').asName(), 'DCTDecode');
      assert.equal(picture.get('Width').asNumber(), 850);
      assert.equal(document.loadImage(picture).getNumberOfComponents(), 3);
    }
    assert.deepEqual(pageTexts(document), ['', '']);
  });

  test('pictures has one page for each kind of picture', async () => {
    const document = await open(await pictures());
    assert.equal(document.countPages(), pictureKinds.length);
    const seen = pictureKinds.map((_, i) => {
      const object = document.findPage(i).get('Resources', 'XObject', 'Im0');
      const image = document.loadImage(object);
      const space = image.getColorSpace();
      return {
        filter: object.get('Filter').isName()
          ? object.get('Filter').asName()
          : null,
        space: space?.getType() ?? null,
        bits: image.getBitsPerComponent(),
        mask: !object.get('SMask').isNull(),
      };
    });
    assert.deepEqual(
      Object.fromEntries(pictureKinds.map((k, i) => [k, seen[i]])),
      {
        rgb: { filter: 'DCTDecode', space: 'RGB', bits: 8, mask: false },
        grey: { filter: null, space: 'Gray', bits: 8, mask: false },
        bitonal: { filter: null, space: 'Gray', bits: 1, mask: false },
        cmyk: { filter: 'DCTDecode', space: 'CMYK', bits: 8, mask: false },
        masked: { filter: null, space: 'RGB', bits: 8, mask: true },
        indexed: { filter: null, space: 'Indexed', bits: 8, mask: false },
      },
    );
  });

  test('blankPages are blank where it says, and only there', async () => {
    const document = await open(await blankPages());
    for (let i = 0; i < document.countPages(); i++) {
      const pixels = await look(document, i);
      const white = pixels.every((value) => value === 255);
      assert.equal(white, blankAt.includes(i), `page ${i}`);
    }
  });

  test('locked opens only with its password, commas and accents too', async () => {
    const password = 'pässe, wörd';
    const document = await openPdf(await locked(password));
    assert.equal(document.needsPassword(), true);
    assert.equal(document.authenticatePassword('pässe'), 0);
    assert.ok(document.authenticatePassword(password) > 0);
    assert.deepEqual(pageTexts(document), [1, 2].map(pageWords));
    const encryption = document.getMetaData('encryption') ?? '';
    assert.match(encryption, /AES/);
    assert.match(encryption, /256/);
  });

  test('limited opens without a password but forbids printing, copying and changing', async () => {
    const document = await openPdf(await limited('owner'));
    assert.equal(document.needsPassword(), false);
    for (const permission of ['print', 'copy', 'edit'] as const)
      assert.equal(document.hasPermission(permission), false, permission);
    assert.ok(document.authenticatePassword('owner') > 0);
    assert.equal(document.hasPermission('print'), true);
  });

  test('truncated is repaired, keeping its pages', async () => {
    const document = await open(await truncated());
    assert.equal(document.wasRepaired(), true);
    assert.equal(document.countPages(), truncatedPages);
  });

  test('notPdf is refused', async () => {
    await assert.rejects(openPdf(notPdf()));
  });

  test('huge(n) has n pages and stays small', async () => {
    const bytes = await huge(2000);
    const document = await open(bytes);
    assert.equal(document.countPages(), 2000);
    assert.equal(pageTexts(document).at(-1), pageWords(2000));
    assert.ok(bytes.length < 1_000_000, `${bytes.length} bytes`);
  });

  test('cropped shows only its crop boxes, turned where they are', async () => {
    const document = await open(await cropped());
    crops.forEach(({ box, turn }, i) => {
      const [x0, y0, x1, y1] = box;
      const size = [x1 - x0, y1 - y0];
      assert.deepEqual(seenSize(document, i), turn ? size.reverse() : size);
      // The whole sheet is still there, outside what is shown.
      const media = document.findPage(i).get('MediaBox').asJS();
      assert.deepEqual(media, [0, 0, 595, 842]);
    });
  });

  test('attachments holds its files, contents and all', async () => {
    const document = await open(await attachments());
    const files = document.getEmbeddedFiles();
    assert.deepEqual(Object.keys(files).sort(), Object.keys(attached).sort());
    for (const [name, spec] of Object.entries(files))
      assert.equal(
        document.getEmbeddedFileContents(spec)?.asString(),
        attached[name],
      );
  });

  test('secretEverywhere has its word in every place it says', async () => {
    const document = await open(await secretEverywhere());
    const page = document.loadPage(0);
    const places = {
      text: pageTexts(document)[0],
      title: document.getMetaData('info:Title'),
      subject: document.getMetaData('info:Subject'),
      bookmark: document.loadOutline()?.[0]?.title,
      link: page.getLinks()[0]?.getURI(),
      attachment: Object.keys(document.getEmbeddedFiles())[0],
      note: page
        .getAnnotations()
        .find((a) => a.getType() === 'Text')
        ?.getContents(),
    };
    assert.deepEqual(places, { ...secretPlaces });
    for (const value of Object.values(places))
      assert.ok(value?.includes(secret));
  });

  test('every document is the same each time it is made', async () => {
    for (const [name, make] of Object.entries(makers)) {
      const [a, b] = [await open(await make()), await open(await make())];
      assert.equal(a.countPages(), b.countPages(), name);
      assert.deepEqual(pageTexts(a), pageTexts(b), name);
    }
    const password = 'secret';
    const [a, b] = [
      await openPdf(await locked(password)),
      await openPdf(await locked(password)),
    ];
    a.authenticatePassword(password);
    b.authenticatePassword(password);
    assert.deepEqual(pageTexts(a), pageTexts(b));
  });
});
