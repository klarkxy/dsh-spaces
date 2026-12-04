import React, { type ReactElement } from "react";
import { BRAND_IMAGE_FILE } from "../../../../src/shared/brand-artwork";
import { staticAssetUrl } from "../../../../src/shared/static-asset-url";

export function SpacesBrandMark({ size, className, src = staticAssetUrl(BRAND_IMAGE_FILE) }: { size: number; className?: string; src?: string }): ReactElement {
  return <img src={src} width={size} height={size} className={className ? `dsh-spaces-brand-mark ${className}` : "dsh-spaces-brand-mark"}
    alt="" aria-hidden="true" draggable={false}
    style={{ objectFit: "contain", borderRadius: "22%" }} />;
}
