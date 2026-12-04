import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkbenchApi, WorkbenchJob, WorkbenchSpace, WorkbenchState } from "../../src/shared/workbench.ts";
import type { WorkbenchProductObservation, WorkbenchProductRequest, WorkbenchProductResult } from "../../src/shared/workbench-product.ts";
import { SpaceTemplatesPage } from "../../packages/plugin/src/workbench/templates/page.tsx";
import { detectTemplateFile } from "../../packages/plugin/src/workbench/templates/detect.ts";
import { importTemplateFile } from "../../packages/plugin/src/workbench/templates/import-section.tsx";
import { TemplatesError } from "../../packages/plugin/src/workbench/templates/errors.tsx";
import { SPACE_AVATARS } from "../../src/shared/space-avatars.ts";
import { CreateDialog, ExportShareDialog, SaveTemplateDialog } from "../../packages/plugin/src/workbench/view/create-dialog.tsx";
import { IconPicker, type IconSelection } from "../../packages/plugin/src/workbench/view/icon-picker.tsx";
import { WorkbenchController, type WorkbenchEnv } from "../../packages/plugin/src/workbench/store.ts";
import type { WorkbenchClientApi } from "../../packages/plugin/src/workbench/http-api.ts";
import { stateEventsFromState } from "../helpers/workbench-state-events.ts";
import { t } from "../../packages/plugin/src/workbench/i18n.ts";

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const EPOCH = "aa".repeat(32);
const REVISION = "bb".repeat(32);
const OBSERVATION: WorkbenchProductObservation = { serviceEpoch: EPOCH, expectedRevision: REVISION };

function memoryStorage(): WorkbenchEnv["storage"] {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
  };
}

function space(partial: Partial<WorkbenchSpace> & Pick<WorkbenchSpace, "id">): WorkbenchSpace {
  return {
    displayName: partial.displayName ?? partial.id,
    isHost: false,
    hasWebApp: true,
    icon: "",
    status: "running",
    generation: 1,
    managed: true,
    dshVersion: null,
    startWithDesktop: false,
    ...partial,
  };
}

const manager = space({ id: "hub", displayName: "Hub", isHost: true });
const alpha = space({ id: "alpha", displayName: "Alpha" });
const beta = space({ id: "beta", displayName: "Beta" });

function state(): WorkbenchState {
  return {
    protocolVersion: 2,
    serviceEpoch: EPOCH,
    revision: REVISION,
    availability: "ready",
    role: "manager",
    managerId: "hub",
    owner: { kind: "web", since: "2026-09-21T00:00:00.000Z" },
    writable: true,
    mode: "verified-full",
    dshVersion: "0.1.5-rc.2",
    maintenance: false,
    reasons: [],
    spaces: [manager, alpha, beta],
    jobs: [],
  };
}
import "../support/static-assets";

function job(partial: Partial<WorkbenchJob> & Pick<WorkbenchJob, "kind">): WorkbenchJob {
  return {
    id: "job-1",
    requestId: "req-1",
    status: "succeeded",
    phase: "done",
    message: "ok",
    affectedSpaceIds: [],
    createdAt: "2026-09-21T00:00:00.000Z",
    updatedAt: "2026-09-21T00:00:00.000Z",
    canCancel: false,
    ...partial,
  };
}

function defaultProduct(request: WorkbenchProductRequest): WorkbenchProductResult {
  if (request.method === "templates") {
    return {
      method: "templates",
      templates: [{
        id: "dev",
        name: "dev",
        displayName: "Development",
        plugins: [{ packageName: "dsh-outline", resolvedVersion: "1.2.0", source: "npm" }],
        createdAt: "2026-09-21T00:00:00.000Z",
        recipe: { schemaVersion: 1, displayName: "Development", plugins: [] },
      }],
      observation: OBSERVATION,
    };
  }
  if (request.method === "base.versions") {
    return { method: "base.versions", base: request.base, versions: ["0.1.5-rc.2"], preferred: "0.1.5-rc.2", observation: OBSERVATION };
  }
  throw new Error(request.method);
}

function fakeApi(product: (request: WorkbenchProductRequest) => WorkbenchProductResult): WorkbenchClientApi {
  return {
    state: async () => state(),
    stateEvents: stateEventsFromState(async () => state()),
    startupStatus: async () => ({ serviceEpoch: "a".repeat(64), managerId: "hub", phase: "ready" as const, reasons: [], failure: null }),
    detail: async (spaceId) => ({
      space: { id: spaceId, displayName: spaceId, isHost: false, hasWebApp: true, status: "running" },
      models: { status: "unconfigured", routeNames: [], defaultModel: null, missingCredentials: [] },
      plugins: [],
      diagnostics: [],
    }),
    submit: async (command, requestId) => job({ kind: command.kind, requestId, id: requestId }),
    job: async (id) => job({ kind: "job", id, requestId: id }),
    cancel: async (id) => job({ kind: "cancel", id, requestId: id }),
    view: async (spaceId) => ({
      serviceEpoch: EPOCH,
      spaceId,
      generation: 1,
      origin: "http://127.0.0.1:3101",
      entryOrigin: "http://127.0.0.1:3100",
      entryPath: `/view/${spaceId}`,
      channel: `ch-${spaceId}-1`,
    }),
    preview: async () => { throw new Error("not used"); },
    product: async (request) => product(request),
    plugins: async () => [],
    runtimes: async () => [],
    backups: async () => [],
  };
}

const controllers: WorkbenchController[] = [];
afterEach(() => {
  for (const instance of controllers.splice(0)) instance.stop();
});

function controller(api: WorkbenchClientApi): WorkbenchController {
  const instance = new WorkbenchController(api, {
    uuid: () => "uuid-1",
    storage: memoryStorage(),
    systemLocaleTag: () => "zh-CN",
    hidden: () => false,
    onVisibilityChange: () => () => undefined,
    onUserInteraction: () => () => undefined,
    addMessageListener: () => () => undefined,
    openUrl: () => undefined,
    downloadFile: () => undefined,
    writeClipboard: async () => undefined,
    now: () => Date.parse("2026-09-21T00:00:00.000Z"),
  });
  controllers.push(instance);
  return instance;
}

function html(ctrl: WorkbenchController): string {
  return renderToStaticMarkup(React.createElement(SpaceTemplatesPage, {
    ui: ctrl.getSnapshot(),
    controller: ctrl,
  }));
}

function file(name: string, bytes: Uint8Array): File {
  return {
    name,
    size: bytes.length,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as File;
}

test("the templates page manages saved local templates and shows an empty state when none exist", async () => {
  const emptyCtrl = controller(fakeApi((req) =>
    req.method === "templates" ? { method: "templates", templates: [], observation: OBSERVATION } : defaultProduct(req),
  ));
  await emptyCtrl.poll();
  emptyCtrl.setHomeTab("templates");
  await flush();
  const emptyPage = html(emptyCtrl);
  assert.ok(emptyPage.includes('data-templates="true"'));
  assert.ok(emptyPage.includes('data-templates-empty="true"'));

  const ctrl = controller(fakeApi(defaultProduct));
  await ctrl.poll();
  ctrl.setHomeTab("templates");
  await flush();
  const populated = html(ctrl);
  assert.ok(populated.includes('data-template-card="true"'));
  assert.ok(populated.includes('data-template-use="dev"'));
  assert.ok(populated.includes('data-template-delete="dev"'));
  assert.ok(populated.includes("Development"));
  assert.ok(populated.includes("dsh-outline"));
});

test("the create dialog switches across blank, template and share-file import modes", async () => {
  const ctrl = controller(fakeApi(defaultProduct));
  await ctrl.poll();
  await ctrl.loadTemplates();
  const renderCreate = (mode: "blank" | "template" | "import", templateId?: string) => renderToStaticMarkup(
    React.createElement(CreateDialog, {
      ui: ctrl.getSnapshot(), controller: ctrl, initialMode: mode, initialTemplateId: templateId, error: null,
    }),
  );
  const blank = renderCreate("blank");
  assert.ok(blank.includes('data-create-mode="blank"'));
  assert.equal(blank.includes('data-templates-dropzone="true"'), false);
  assert.ok(blank.includes('data-create-icon-kind="avatar"'));
  assert.ok(blank.includes(`data-create-icon-file="${SPACE_AVATARS[0]!.file}"`));
  assert.ok(blank.includes(`data-icon-file="${SPACE_AVATARS[0]!.file}"`));
  const fromTemplate = renderCreate("template", "dev");
  assert.ok(fromTemplate.includes('data-create-template-select="true"'));
  assert.ok(fromTemplate.includes("Development"));
  assert.ok(fromTemplate.includes('data-create-icon-kind="avatar"'));
  assert.ok(fromTemplate.includes(`data-create-icon-file="${SPACE_AVATARS[0]!.file}"`));
  assert.equal(fromTemplate.includes("data-icon-picker"), false);
  const fromFile = renderCreate("import");
  assert.ok(fromFile.includes('data-templates-dropzone="true"'));
  assert.ok(fromFile.includes(t("zh", "templates.drop.hint")));
  assert.ok(fromFile.includes('accept=".dshspace,application/zip"'));
  assert.ok(fromFile.includes(`data-create-icon-file="${SPACE_AVATARS[0]!.file}"`));
});

test("create-dialog icon selection is held by the parent across a picker remount", () => {
  const chosen: IconSelection = { kind: "avatar", file: SPACE_AVATARS[5]!.file };
  const render = (mode: "blank" | "template") => renderToStaticMarkup(
    React.createElement("div", { "data-create-mode": mode, "data-create-icon-file": chosen.file },
      mode === "blank" ? React.createElement(IconPicker, { locale: "zh", selection: chosen, onChange() {} }) : null,
    ),
  );
  const blank = render("blank");
  assert.ok(blank.includes(`data-icon-file="${chosen.file}"`));
  const template = render("template");
  assert.equal(template.includes("data-icon-picker"), false);
  assert.ok(template.includes(`data-create-icon-file="${chosen.file}"`));
  const restored = render("blank");
  assert.ok(restored.includes(`data-icon-kind="avatar"`));
  assert.ok(restored.includes(`data-icon-file="${chosen.file}"`));
});

test("save-template and export-share dialogs preselect the target space", async () => {
  const ctrl = controller(fakeApi(defaultProduct));
  await ctrl.poll();
  ctrl.openSaveTemplate("beta");
  const saveHtml = renderToStaticMarkup(React.createElement(SaveTemplateDialog, {
    ui: ctrl.getSnapshot(), controller: ctrl, spaceId: "beta", error: null,
  }));
  assert.ok(saveHtml.includes('data-save-template-dialog="true"'));
  assert.ok(saveHtml.includes("Beta"));
  ctrl.openExportShare("beta");
  const exportHtml = renderToStaticMarkup(React.createElement(ExportShareDialog, {
    ui: ctrl.getSnapshot(), controller: ctrl, spaceId: "beta", error: null,
  }));
  assert.ok(exportHtml.includes('data-export-share-dialog="true"'));
  assert.ok(exportHtml.includes("Beta"));
  assert.ok(exportHtml.includes(t("zh", "share.includeConfig")));
});

test("the drop zone accepts only share archives; template JSON and share-code text are unknown", () => {
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]);
  assert.equal(detectTemplateFile("share.dshspace", zip), "share-archive");
  assert.equal(detectTemplateFile("share.dshspace", new TextEncoder().encode("not a zip")), "share-archive");
  assert.equal(detectTemplateFile("package.json", new TextEncoder().encode('{"kind":"unknown-format","formatVersion":2}')), "unknown");
  assert.equal(detectTemplateFile("code.txt", new TextEncoder().encode("DSHBP2:abc")), "unknown");
  assert.equal(detectTemplateFile("notes.txt", new TextEncoder().encode("just a note")), "unknown");
});

test("a picked share archive starts import preview and other files are reported", async () => {
  const ctrl = controller(fakeApi(defaultProduct));
  await ctrl.poll();
  const previews: string[] = [];
  ctrl.previewImportArchive = (_archiveBase64, fileName) => { previews.push(fileName); };
  const errors: string[] = [];
  let ready = 0;
  await importTemplateFile(
    file("share.dshspace", new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00])),
    ctrl,
    "zh",
    (message) => errors.push(message),
    () => { ready += 1; },
  );
  assert.deepEqual(previews, ["share.dshspace"]);
  assert.deepEqual(errors, [] as string[]);
  assert.equal(ready, 1);

  await importTemplateFile(
    file("package.json", new TextEncoder().encode('{"kind":"unknown-format","formatVersion":2}')),
    ctrl,
    "zh",
    (message) => errors.push(message),
    () => { ready += 1; },
  );
  assert.deepEqual(errors, [t("zh", "templates.drop.unknown")]);
  assert.equal(ready, 1);
});

test("a template failure is visible in the first frame", async () => {
  const failure = renderToStaticMarkup(React.createElement(TemplatesError, { message: "boom" }));
  assert.ok(failure.includes('role="alert"'));
  assert.ok(failure.includes("boom"));
  assert.equal(failure.includes("opacity:0"), false);
});
