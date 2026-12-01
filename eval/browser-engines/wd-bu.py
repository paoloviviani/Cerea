import asyncio, os
os.environ["ANONYMIZED_TELEMETRY"]="false"
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.messages import ModelResponse, ToolCallPart, TextPart
from browser_use import Agent, Browser
n=[0]
def fn(m,i):
    n[0]+=1
    if n[0]==1: return ModelResponse(parts=[ToolCallPart("python",{"code":"goto_url('about:blank'); print('WEBDRIVER', js('navigator.webdriver'))"})])
    return ModelResponse(parts=[TextPart("x")])
async def main():
    a=Agent("wd",llm=FunctionModel(fn),browser=Browser("chromium",headless=True,executable_path=os.environ["CHROME"],live_view=False),judge=False,use_vision=False)
    r=await a.run(max_steps=4,timeout=60)
    for m in r.messages:
        for p in getattr(m,'parts',[]):
            c=getattr(p,'content',None)
            if isinstance(c,(list,str)) and 'WEBDRIVER' in str(c): print(str(c)[:100])
asyncio.run(main())
