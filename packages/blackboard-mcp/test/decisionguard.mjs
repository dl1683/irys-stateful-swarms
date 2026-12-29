import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

for (const scenario of ['withdraw', 'replace', 'unrelated', 'escalate', 'old board', 'two questions']) {
  test(scenario, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'blackboard-'));
    let client, id;
    t.after(async () => {
      await client.close();
      rmSync(dir, {recursive:true, force:true});
    });
    async function start() {
      client = new Client({name:'decision-test',version:'1'});
      await client.connect(new StdioClientTransport({
        command:process.execPath, args:[fileURLToPath(new URL('../dist/index.js', import.meta.url))],
        env:{CLAUDE_PROJECT_DIR:dir, BLACKBOARD_MCP_OUTPUT:'json'}
      }));
    }
    async function call(name, args={}) {
      const result = await client.callTool({name, arguments:id ? {blackboard_id:id,...args} : args});
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    await start();
    id = (await call('bb_create',{task:'Checkout test'})).blackboard_id;
    const path = join(dir,'.blackboard',id,'state.json');
    const disk = () => JSON.parse(readFileSync(path,'utf8'));
    const question = (priority,content='Passed?') => call('bb_add_signal',{signal_type:'question',content,priority});
    const add = async entry => (await call('bb_add_entries',{entries:[entry]})).created_entries[0].id;
    const s = (await question(scenario==='escalate'?'medium':'critical')).signal.id;
    const ready = async () => (await call('bb_convergence')).converged;
    let answer;
    if (scenario==='escalate') {
      assert.equal((await question('critical')).deduped,true);
      await question('low');
      assert.equal(disk().signals[0].priority,'critical');
      assert.equal(disk().signals.length,1);
    } else {
      assert.equal(await ready(),false);
      const ids = [s];
      if (scenario==='two questions') ids.push((await question('critical','Reviewed?')).signal.id);
      answer = await add({content:'Approved',addresses_signals:ids});
      assert.equal(await ready(),true);
      if (scenario==='unrelated') await add({content:'Different task'});
      else if (scenario==='old board') {
        const old = disk();
        old.entries[0].status='superseded';
        writeFileSync(path,JSON.stringify(old));
      } else {
        const replaces = ['replace','two questions'].includes(scenario);
        const next = await add({content:'Correction',supersedes_entries:[answer],addresses_signals:replaces?[s]:[]});
        if (replaces) answer=next;
      }
    }
    await client.close();
    await start();
    const complete = ['replace','unrelated'].includes(scenario);
    assert.equal(await ready(),complete);
    const open = (await call('bb_synthesis')).open_signals;
    assert.equal(open.length,complete?0:1);
    if (scenario==='old board') {
      assert.equal(disk().signals[0].status,'addressed','reads must leave history on disk alone');
    } else {
      assert.equal(disk().signals[0].addressed_by,complete||scenario==='two questions'?answer:null);
    }
    if (!complete) {
      await add({content:'Retest passed',addresses_signals:[open[0].id]});
      assert.equal(await ready(),true);
    }
  });
}
