import {afterEach,expect,it,vi} from "vitest";
import {cleanup,fireEvent,render,screen} from "@testing-library/react";
import {JourneyCards} from "../src/client/components/onboarding/JourneyCards.tsx";
import {journeyPrompt,type JourneyKey} from "../src/client/lib/journey-prompts.ts";
import {setLocale} from "../src/client/i18n/index.ts";
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
it.each(["zh-CN","en-US"] as const)("三条路线提供可聚焦原生按钮与可编辑草稿 %s",locale=>{
  setLocale(locale);const choose=vi.fn(),fetch=vi.fn();vi.stubGlobal("fetch",fetch);
  render(<JourneyCards onChoose={choose}/>);
  const buttons=screen.getAllByRole("button");expect(buttons).toHaveLength(3);
  for(const [index,key] of (["personal","team","knowledge"] as JourneyKey[]).entries()){
    buttons[index]!.focus();expect(document.activeElement).toBe(buttons[index]);fireEvent.click(buttons[index]!);
    expect(choose).toHaveBeenLastCalledWith(key);expect(journeyPrompt(key).length).toBeGreaterThan(40);expect(journeyPrompt(key).length).toBeLessThan(1000);
  }
  expect(fetch).not.toHaveBeenCalled();
});
it("不可操作时三卡均禁用且不触发选择",()=>{
  const choose=vi.fn();render(<JourneyCards onChoose={choose} disabled/>);
  for(const button of screen.getAllByRole("button")){expect((button as HTMLButtonElement).disabled).toBe(true);fireEvent.click(button);}
  expect(choose).not.toHaveBeenCalled();
});
