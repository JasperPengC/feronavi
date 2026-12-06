import { ownImportValue, type ImportMapping } from "../../../shared/import-mapping.ts";
import { t } from "../../i18n/index.ts";
export function ImportLossSummary({ header, mapping }: { header: string[]; mapping: ImportMapping }) {
  const skipped = header.filter(column => !ownImportValue(mapping.fieldMap, column) && column !== mapping.externalIdColumn);
  return <section className="import-loss-summary" aria-label={t("im.lossTitle")}>
    <h3>{t("im.lossTitle")}</h3>
    <p>{t("im.lossFields")}</p>
    <p>{t("im.lossRelations")}</p>
    {skipped.length > 0 && <p>{t("im.lossSkipped", { columns: skipped.join("、") })}</p>}
  </section>;
}
