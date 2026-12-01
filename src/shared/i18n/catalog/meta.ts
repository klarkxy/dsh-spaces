export const en = {
  "title": "DSH Spaces",
  "description": "Manage and switch between independent DSH workspaces."
};

export const zh: { [K in keyof typeof en]: string } = {
  "title": "DSH Spaces",
  "description": "管理并快速切换多个独立的 DSH 工作空间。"
};

export type MetaMessageKey = keyof typeof en;
