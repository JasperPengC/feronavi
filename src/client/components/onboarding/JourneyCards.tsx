import {t,useLocale} from "../../i18n/index.ts";
import type {JourneyKey} from "../../lib/journey-prompts.ts";
import "../../styles/journeys.css";
export function JourneyCards({onChoose,disabled=false}:{onChoose:(key:JourneyKey)=>void;disabled?:boolean}){
  useLocale();
  return <div className="journey-cards" role="group" aria-label={t("journey.title")}>
    {(["personal","team","knowledge"] as const).map(key=><button type="button" key={key} className="journey-card" disabled={disabled}
      aria-label={t(`journey.${key}`)} onClick={()=>onChoose(key)}>
      <strong>{t(`journey.${key}`)}</strong><span>{t(`journey.${key}Hint`)}</span>
    </button>)}
  </div>;
}
