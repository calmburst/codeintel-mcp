import { mock, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import chokidar from 'chokidar';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/core/config.mjs';
import { openIndexDb, openDb, setMeta } from '../src/core/db.mjs';
import { indexStatus } from '../src/core/index.mjs';
import { crgDbPath } from '../src/core/paths.mjs';
import { reindex } from '../src/index/indexer.mjs';
import { buildChunkWriter, embedPending } from '../src/search/chunkPipeline.mjs';
import { collectSymbols, parse } from '../src/index/parser.mjs';
import { chunkFile } from '../src/index/chunker.mjs';
import { walk, makeIgnoredPredicate } from '../src/index/walker.mjs';
import { startWatch } from '../src/index/watcher.mjs';
import { vectorCoverage, upsertVector } from '../src/search/vector.mjs';
import { loadChunkVectors, normalize, dot } from '../src/search/cosine.mjs';
import { effectiveVectorCoverage } from '../src/search/hybrid.mjs';
import { getEmbedder } from '../src/embed/embedder.mjs';
import { findExisting } from '../src/search/findExisting.mjs';
import { cloneFamily } from '../src/search/cloneFamily.mjs';
import { collapseCandidateFamilies } from '../src/search/duplicates.mjs';
import { symbolChurn } from '../src/structural/churn.mjs';
import { impact } from '../src/structural/structural.mjs';
import { changePack } from '../src/agent/changePack.mjs';
import { doctor } from '../src/agent/doctor.mjs';

const dir = mkdtempSync(join(tmpdir(), 'ci-search-regressions-'));
process.env.CODEINTEL_HOME = join(dir, 'operator');
test.after(() => rmSync(dir, {recursive:true, force:true}));

function project(files = {}) {
    const root = mkdtempSync(join(dir,'repo-'));
    for (const [file, text] of Object.entries(files)) {
        const path = join(root,file);
        mkdirSync(dirname(path),{recursive:true});
        writeFileSync(path,text);
    }
    const cfg = {...loadConfig(root), embedder:'hash', embedDim:16};
    const db = openIndexDb(root,{create:true, embedDim:16, embedder:'hash'});
    const reconcile = () => reindex(root,cfg,{db,onChangedFile:buildChunkWriter(cfg)});
    return {root,cfg,db,reconcile};
}

function git(root,...args) {
    return execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid','-c','commit.gpgsign=false','-C',root,...args],{encoding:'utf8'}).trim();
}

test('reconcile re-resolves imports without rewriting unchanged declarations', t=>{
    const {root,db,reconcile}=project({'use.ts':"import { f } from './dep'; export function use(){return f()}"}); t.after(()=>db.close());
    reconcile();
    const id=db.prepare("SELECT chunk_id FROM chunks WHERE symbol_name='use'").get().chunk_id;
    writeFileSync(join(root,'dep.ts'),'export function f(){}');
    reconcile();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_deps').get().n,1);
    assert.equal(db.prepare("SELECT chunk_id FROM chunks WHERE symbol_name='use'").get().chunk_id,id);
});

test('dependency-only refresh uses precisely the importer bytes observed by its SHA check', t => {
    const {root, db, reconcile} = project({'use.ts': "import './dep'; export function use(){}"});
    t.after(() => db.close());
    reconcile();
    writeFileSync(join(root, 'dep.ts'), 'export const value = 1;');
    const file = join(root, 'use.ts');
    const read = fs.readFileSync;
    let reads = 0;
    const spy = mock.method(fs, 'readFileSync', (...args) => {
        const bytes = read(...args);
        if (args[0] === file && ++reads === 1) writeFileSync(file, "import './other'; export function newer(){}");
        return bytes;
    });
    syncBuiltinESMExports();
    try { reconcile(); } finally { spy.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(reads, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_deps').get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM symbols WHERE name='use'").get().n, 1);
    reconcile();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM file_deps').get().n, 0);
});

test('preamble retains destructuring function initializers and Python comments do not dedent functions', ()=>{
    const js='const { name } = () => 123456;';
    assert.ok(chunkFile('x.ts',js,parse('x.ts',js)).some(c=>c.content.includes('123456')));
    const py='def f():\n    start = 1\n# left comment\n    return start\n';
    const tree=parse('x.py',py);
    assert.equal(collectSymbols(tree)[0].endLine,4);
    assert.ok(chunkFile('x.py',py,tree).some(c=>c.kind==='function' && c.content.includes('return start')));
});

test('walk and watch agree on partially wildcarded directory prefixes, two-dot names and blacklisted basenames', t=>{
    const {root,cfg,db}=project({'.gitignore':'packages/pkg-core/\n..cache/\n','packages/pkg-core/src/file.ts':'','..cache/file.ts':'','keep.ts':''}); t.after(()=>db.close());
    cfg.include=['packages/pkg*/src/*.ts'];
    cfg.blacklist=[...cfg.blacklist,'keep.ts'];
    const paths=walk(root,cfg).map(r=>r.rel);
    const ignored=makeIgnoredPredicate(root,cfg);
    for(const name of ['keep.ts','packages/pkg-core/src/file.ts','..cache/file.ts']) assert.equal(!ignored(join(root,name),statSync(join(root,name))),paths.includes(name),name);
    assert.ok(paths.includes('packages/pkg-core/src/file.ts'));
    assert.ok(paths.includes('keep.ts'));
    assert.ok(!paths.includes('..cache/file.ts'));
});

test('editing .gitignore subscribes to newly visible descendants', {timeout: 10000}, async t=>{
    const {root,cfg,db}=project({'.gitignore':'hidden/\n','hidden/a.ts':'','ready.ts':''}); t.after(()=>db.close()); cfg.idleWatermarkMs=10;
    const seen=new Set(), monitor=startWatch(root,cfg,{enqueue:paths=>paths.forEach(p=>seen.add(p))});
    t.after(()=>monitor.stop());
    async function until(path) {
        const end=Date.now()+3200;
        while(Date.now()<end) {
            writeFileSync(path,String(Date.now()));
            await new Promise(resolve=>setTimeout(resolve,300));
            if(seen.has(path))return;
        }
        assert.fail('watcher did not report '+path);
    }
    await until(join(root,'ready.ts'));
    writeFileSync(join(root,'.gitignore'),'');
    await until(join(root,'hidden/a.ts'));
});

test('ignore changes between crawl and readiness trigger another subscription', async t => {
    const {root, cfg, db} = project({'.gitignore':'one/\n', 'one/x.ts':'', 'two/x.ts':''});
    t.after(() => db.close());
    const subscriptions = [];
    const spy = mock.method(chokidar, 'watch', (_path, opts) => {
        const handle = new EventEmitter();
        handle.close = async () => {};
        subscriptions.push({ handle, ignored: opts.ignored });
        return handle;
    });
    let watch;
    try {
        watch = startWatch(root, cfg, { enqueue() {} });
        const first = subscriptions[0];
        first.handle.emit('ready');
        const rules = join(root, '.gitignore');
        writeFileSync(rules, 'two/\n');
        first.handle.emit('change', rules);
        const replacement = subscriptions[1];
        const target = join(root, 'two');
        assert.equal(replacement.ignored(target, statSync(target)), true);
        // No second event is delivered by either subscription in this window.
        writeFileSync(rules, '');
        replacement.handle.emit('ready');
        assert.equal(subscriptions.length, 3);
        assert.equal(subscriptions[2].ignored(target, statSync(target)), false);
        subscriptions[2].handle.emit('ready');
    } finally { await watch?.stop(); spy.mock.restore(); }
});

test('incomplete graph is reported and later-starting chunks cannot cover a symbol', async t=>{
    const {root,cfg,db,reconcile}=project({'x.ts':'export function f(){return 1}'}); t.after(()=>db.close());
    reconcile();
    db.exec("UPDATE chunks SET start_line=2,end_line=2 WHERE symbol_name='f'; UPDATE symbols SET start_line=1,end_line=2 WHERE name='f'");
    assert.equal((await indexStatus(root,{refresh:false})).missingSymbolChunks,1);
    mkdirSync(join(root,'.code-review-graph'));writeFileSync(join(root,'.code-review-graph','graph.db'),'bad database');
    const r=await doctor(root,cfg,{db});
    assert.equal(r.ok,false);assert.ok(r.explanations.some(e=>e.code==='graph-unreadable'));
});

test('legacy migration pairs large duplicate coordinate groups one to one', t=>{
    const {root,db,reconcile}=project({'x.ts':'export function f(){}'}); reconcile();
    const fid=db.prepare("SELECT file_id FROM files WHERE path='x.ts'").get().file_id;
    const symbol=db.prepare('INSERT INTO symbols(file_id,name,kind,start_line,end_line) VALUES(?,?,?,?,?)');
    const chunk=db.prepare('INSERT INTO chunks(file_id,kind,symbol_name,content,chunk_hash,start_line,end_line) VALUES(?,?,?,?,?,?,?)');
    db.exec('BEGIN');
    for(let i=0;i<1000;i++){symbol.run(fid,'same','function',5,null);chunk.run(fid,'function','same','',String(i),5,7);}
    symbol.run(fid,'mixed','function',5,null); symbol.run(fid,'mixed','function',5,7);
    chunk.run(fid,'function','mixed','','mixed-7',5,7); chunk.run(fid,'function','mixed','','mixed-9',5,9);
    setMeta(db,'schema_version',6);db.exec('COMMIT');db.close();
    const migrated=openIndexDb(root,{embedDim:16});t.after(()=>migrated.close());
    assert.equal(migrated.prepare("SELECT COUNT(*) n FROM symbols WHERE name='same' AND end_line=7").get().n,1000);
    assert.deepEqual(migrated.prepare("SELECT end_line FROM symbols WHERE name='mixed' ORDER BY symbol_id").all().map(row=>row.end_line), [9,7]);
});

test('three-dot range defaults its right side to HEAD, not working copy', async t=>{
    const {root,cfg,db,reconcile}=project({'x.ts':'export function common(){}\n'});t.after(()=>db.close());
    git(root,'init','-q','-b','main');git(root,'add','x.ts');git(root,'commit','-qm','base');git(root,'branch','other');
    writeFileSync(join(root,'x.ts'),'export function common(){}\nexport function committed(){}\n');git(root,'commit','-qam','right');
    git(root,'checkout','-q','other');writeFileSync(join(root,'x.ts'),'export function left(){}\n');git(root,'commit','-qam','left');git(root,'checkout','-q','main');
    writeFileSync(join(root,'x.ts'),'export function common(){}\nexport function uncommitted(){}\n');
    reconcile();
    const r=await changePack(root,cfg,{range:'other...',db,maxFiles:10,maxSymbols:20});
    const names=r.changedSymbols.map(s=>s.name);
    assert.ok(names.includes('committed'));assert.ok(!names.includes('uncommitted'));assert.ok(!names.includes('left'));
});

test('affected plan uses symbols beyond display budget', async t=>{
    const {root,cfg,db,reconcile}=project({'x.ts':'export function old(){}\n'});t.after(()=>db.close());
    git(root,'init','-q');git(root,'add','x.ts');git(root,'commit','-qm','base');
    writeFileSync(join(root,'x.ts'),'export function old(){ return 1 }\nexport function fresh(){return 2}\n');
    reconcile();
    db.prepare('INSERT INTO coverage_matrix VALUES(?,?,?,?)').run('test/mapped.test.mjs','x.ts','fresh',1);
    const result=await changePack(root,cfg,{maxSymbols:0,db});
    assert.equal(result.changedSymbols.length,0);
    assert.ok(result.changedSymbolsTotal>=2);
    // Qualified symbol resolution must receive all symbols, even when none are displayed.
    assert.equal(result.affected.changedSymbols.length,0);
    assert.ok(result.affected.tests.find(entry => entry.file === 'test/mapped.test.mjs').reasons.some(reason => reason.via === 'coverage-symbol' && reason.symbol === 'fresh'));
    assert.ok(result.affected.complete);
});

test('literal backslash and a path separator stay distinct in a change pack',{skip:process.platform==='win32'},async t=>{
    const {root,cfg,db,reconcile}=project({'x/y.ts':'export function nested(){}','x\\y.ts':'export function literal(){}'});t.after(()=>db.close());
    git(root,'init','-q');reconcile();
    const r=await changePack(root,cfg,{db});
    assert.ok(r.changedFiles.includes('x\\y.ts'));assert.ok(r.changedFiles.includes('x/y.ts'));
    assert.ok(r.changedSymbols.some(s=>s.name==='literal' && s.file==='x\\y.ts'));
    git(root, 'add', '--', 'x/y.ts', 'x\\y.ts'); git(root, 'commit', '-qm', 'base');
    writeFileSync(join(root, 'x\\y.ts'), 'export function committedLiteral(){}');
    git(root, 'add', '--', 'x\\y.ts'); git(root, 'commit', '-qm', 'literal');
    writeFileSync(join(root, 'x/y.ts'), 'export function dirtyNeighbor(){}');
    const range = await changePack(root,cfg,{db, range:'HEAD~1..HEAD'});
    assert.deepEqual(range.changedFiles,['x\\y.ts']);
    assert.ok(range.changedSymbols.some(s=>s.name==='committedLiteral' && s.file==='x\\y.ts'));
    assert.ok(!range.changedSymbols.some(s=>s.file==='x/y.ts'));
});

test('adding a symbol counts its birth but no older changes to the adjacent line', t=>{
    const {root,db}=project();t.after(()=>db.close());git(root,'init','-q');
    for(const line of ['first','second','third']){
        writeFileSync(join(root,'x.ts'),line+'\n');git(root,'add','x.ts');git(root,'commit','-qm',line);
    }
    writeFileSync(join(root,'x.ts'),'third\nexport function born(){}\n');git(root,'commit','-qam','birth');
    assert.equal(symbolChurn(root,'x.ts',2,2).count,1);
});

test('deepening a shallow clone invalidates churn at unchanged HEAD', t=>{
    const {root:src,db}=project();t.after(()=>db.close());git(src,'init','-q');
    for(const value of [1,2,3]){writeFileSync(join(src,'x.ts'),'export const x = '+value+';\n');git(src,'add','x.ts');git(src,'commit','-qm','v'+value);}
    const clone=join(dir,'shallow');
    git(dir,'clone','-q','--depth','1',pathToFileURL(src).href,clone);
    const head=git(clone,'rev-parse','HEAD');
    assert.equal(symbolChurn(clone,'x.ts',1,1).count,1);
    git(clone,'fetch','-q','--deepen','1');assert.equal(git(clone,'rev-parse','HEAD'),head);
    assert.equal(symbolChurn(clone,'x.ts',1,1).count,2);
    git(clone,'fetch','-q','--unshallow');assert.equal(symbolChurn(clone,'x.ts',1,1).count,3);
});

test('local impact depth and node limits are independent', async t=>{
    const {root,db}=project();t.after(()=>db.close());
    mkdirSync(join(root,'.code-review-graph'));const graph=openDb(join(root,'.code-review-graph','graph.db'),{create:true,vec:false});
    graph.exec("CREATE TABLE nodes(qualified_name,file_path,name,kind,line_start); CREATE TABLE edges(source_qualified,target_qualified,kind); INSERT INTO nodes VALUES('a','a.ts','a','function',1),('b','b.ts','b','function',1),('c','c.ts','c','function',1); INSERT INTO edges VALUES('b','a','CALLS'),('c','b','CALLS')");graph.close();
    assert.equal((await impact(root,'a',{maxDepth:0})).fileCount,1);
    assert.equal((await impact(root,'a',{maxDepth:1})).fileCount,2);
    assert.equal((await impact(root,'a',{maxDepth:2})).fileCount,3);
});

test('sparse grouping avoids a full scan for every independent pair', ()=>{
    const size=12000, nodes=Array.from({length:size},(_,i)=>i), adj=new Map(),sim=new Map();
    for(let i=0;i<size;i+=2){adj.set(i,new Set([i+1]));adj.set(i+1,new Set([i]));sim.set(i+','+(i+1),1);}
    const families=collapseCandidateFamilies(nodes,adj,sim);
    assert.equal(families.length,size/2);
    assert.deepEqual(families[0],[0,1]);assert.deepEqual(families.at(-1),[size-2,size-1]);
});

test('clone drift preserves line order, repeated and short lines', async t=>{
    const {root,cfg,db,reconcile}=project({'a.ts':'export function anchor(){}','b.ts':'export function sibling(){}'});t.after(()=>db.close());reconcile();
    const v=new Float32Array(16);v[0]=1;
    for(const [name,body] of [['anchor','alpha\nbeta\n;\n;'],['sibling','beta\nalpha\n;']]){
        const row=db.prepare('SELECT chunk_id FROM chunks WHERE symbol_name=?').get(name);
        db.prepare("UPDATE chunks SET content=?,embedder_version='hash:16' WHERE chunk_id=?").run(body,row.chunk_id);upsertVector(db,row.chunk_id,v);
    }
    const r=await cloneFamily(root,cfg,{symbol:'anchor',threshold:.99,db});
    assert.equal(r.family[0].identical,false);
    assert.ok(r.family[0].anchorHasSiblingLacks.includes(';'));
    const shared = Array.from({length: 12}, (_,i) => 'common(' + i + ')').join('\n');
    db.prepare("UPDATE chunks SET content=? WHERE symbol_name='anchor'").run('moved\n' + shared + '\noldTail');
    db.prepare("UPDATE chunks SET content=? WHERE symbol_name='sibling'").run(shared + '\nmoved\nnewTail');
    const next = await cloneFamily(root,cfg,{symbol:'anchor',threshold:.99,db});
    assert.deepEqual(next.family[0].anchorHasSiblingLacks,['moved','oldTail']);
    assert.deepEqual(next.family[0].siblingHasAnchorLacks,['moved','newTail']);
});

test('verdict considers qualified candidates below the displayed cutoff',async t=>{
    const {root,cfg,db,reconcile}=project({'a.ts':'export function omega(){}','b.ts':'export function theta(){}'});t.after(()=>db.close());reconcile();
    const intent='alpha beta gamma delta';
    const model=await getEmbedder(cfg);
    const q=normalize((await model.embed([intent],'query'))[0]);
    const v=Array.from(q,()=>0); v[q.findIndex(x=>Math.abs(x)<.9)]=1;
    const projection=dot(v,q), perpendicular=normalize(v.map((x,i)=>x-projection*q[i]));
    for(const [name,sim,content] of [['omega',.59,'alpha'],['theta',.65,'unrelated']]){
        const row=db.prepare('SELECT chunk_id FROM chunks WHERE symbol_name=?').get(name);
        db.prepare("UPDATE chunks SET content=?,embedder_version='hash:16' WHERE chunk_id=?").run(content,row.chunk_id);
        upsertVector(db,row.chunk_id,Float32Array.from(q,(x,i)=>sim*x+Math.sqrt(1-sim*sim)*perpendicular[i]));
    }
    const r=await findExisting(root,cfg,{intent,k:1,db});
    assert.equal(r.matches[0].symbol,'omega');
    assert.equal(r.verdict,'review_candidates');assert.equal(r.verdictMatch.symbol,'theta');assert.ok(r.topSim>.6);
});

test('empty filter lists describe no vector scope, and scoped coverage avoids global inventory',t=>{
    const {db,reconcile}=project({'x.ts':'export function f(){}'});t.after(()=>db.close());reconcile();
    for (const opts of [{kinds:[]},{symbols:[]}]){
        const scope={...opts,embedderVersion:'hash:16'};
        assert.equal(vectorCoverage(db,scope).eligible,0); assert.deepEqual(loadChunkVectors(db,16,scope),[]);
    }
    db.prepare("UPDATE chunks SET embedder_version='hash:16'").run();
    const scoped={prepare(sql) {assert.doesNotMatch(sql,/SELECT chunk_id FROM vec_chunks/i);return db.prepare(sql);}};
    assert.equal(effectiveVectorCoverage(scoped,'hash:16',{files:['x.ts']}).current,0);
});

test('stale embedding responses cannot write deleted or changed chunks',async t=>{
    const {root,cfg,db,reconcile}=project({'x.ts':'export function f(){}\nexport function g(){}'});t.after(()=>db.close());reconcile();
    const callback=globalThis.fetch;t.after(()=>{globalThis.fetch=callback;});
    let changed=false;
    const stale=db.prepare("SELECT chunk_id FROM chunks WHERE kind='function' ORDER BY chunk_id").all().map(row=>row.chunk_id);
    globalThis.fetch=async (url,opts)=>{
        if(String(url).endsWith('/api/show')) return Response.json({version:'test'});
        const input=JSON.parse(opts.body).input;
        if(!changed){
            changed=true;
            const other=openIndexDb(root,{embedDim:16});
            other.prepare('DELETE FROM chunks WHERE chunk_id=?').run(stale[0]);
            other.prepare('UPDATE chunks SET chunk_hash=? WHERE chunk_id=?').run('changed-fixture',stale[1]);
            other.close();
        }
        return Response.json({embeddings:input.map(()=>Array(16).fill(1))});
    };
    await embedPending(root,{...cfg,embedder:'nomic',ollamaUrl:'http://stale-fixture.invalid',embedderVersion:'fixture'}, {db,lease:false});
    assert.ok(changed);
    for(const id of stale) assert.equal(db.prepare('SELECT 1 FROM vec_chunks WHERE chunk_id=?').get(BigInt(id)),undefined);
});
