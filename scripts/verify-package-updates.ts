import assert from 'node:assert/strict';
Object.defineProperty(globalThis,'localStorage',{value:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}},configurable:true});
(globalThis as any).window=new EventTarget();
const nav=(userAgent:string,platform:string)=>Object.defineProperty(globalThis,'navigator',{value:{userAgent,platform},configurable:true});
nav('Android arm64','Linux aarch64');
const {useDataSourceStore:store}=await import('../src/store/dataSourceStore');
const {configuredRelease,compareBuildNumbers}=await import('../src/utils/releaseSources');
const {platformAsset}=await import('../src/utils/updateAssets');
const {checkUpdate,downloadApk,CURRENT_VERSION,CURRENT_VERSION_HASH}=await import('../src/utils/updater');
const {useUpdaterStore}=await import('../src/store/updaterStore');
// 版本号随正式版本递进，测试断言的版本同样按当前版本推算，避免每次升版都要改夹具。
const nextPatch = (() => {
  const [major, minor, patch] = CURRENT_VERSION.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
})();
const currentTag = `v${CURRENT_VERSION}`;
for(const source of store.getState().sources)store.getState().deleteSource(source.id);
store.getState().saveSource({id:'packages',kind:'service',name:'电脑服务',url:'https://packages.test/prefix',token:'package-test-token-1234',enabled:true});
let requestCount = 0;
let releases:any[]=[
  {tag_name:`v${nextPatch}`,body:'hash:20261021A',assets:[
    {name:`app_v${nextPatch}_build20261021A_arm64.apk`,browser_download_url:'https://github.com/test/repo/releases/download/test/app.apk'},
    {name:`app_v${nextPatch}_build20261021A_x64.exe`,browser_download_url:'https://github.com/test/repo/releases/download/test/app.exe'},
  ]},
];
globalThis.fetch=(async(url:any,init:any)=>{
  requestCount++;
  assert.equal(String(url),'https://api.github.com/repos/test/repo/releases?per_page=20');
  assert.equal(new Headers(init.headers).get('Authorization'),null);
  return Response.json(releases);
}) as any;
await assert.rejects(configuredRelease(), /没有启用/);
assert.equal(requestCount, 0);
store.getState().saveSource({id:'github-build',kind:'github',name:'GitHub',url:'https://github.com/test/repo',token:'',enabled:true});
let result=await configuredRelease();
assert.equal(result.latest_version,nextPatch);assert.equal(result.version_hash,'20261021A');
assert.equal(platformAsset(result.assets)?.browser_download_url,'https://github.com/test/repo/releases/download/test/app.apk');
assert.equal((await checkUpdate()).hasUpdate,true);
nav('Windows NT 10.0; Win64; x64','Win32');
result=await configuredRelease();assert.equal(result.latest_version,nextPatch);assert.equal(result.version_hash,'20261021A');
const windowsAsset = platformAsset(result.assets)!;
assert.match(windowsAsset.browser_download_url, /app\.exe$/);
let native:any;
let revealed=false;
(globalThis as any).window.__TAURI_INTERNALS__={transformCallback:()=>1,invoke:async(command:string,args:any)=>{
  if(command==='install_apk') {
    assert.ok(args.apkPath.startsWith('C:\\Downloads\\app-update-'));
    revealed=true;return '已尝试打开下载目录，请关闭当前程序后手动安装或替换便携版';
  }
  assert.equal(command,'download_apk');native=args;return `C:\\Downloads\\${args.filename}`;
}};
await downloadApk(windowsAsset.browser_download_url,'app.exe');
assert.equal(native.bearerToken,undefined);
useUpdaterStore.setState({updateInfo:{hasUpdate:true,latestVersion:nextPatch,downloadUrl:windowsAsset.browser_download_url,assetName:windowsAsset.name,versionHash:'20261021A'},downloadedFilePath:'',checkingUpdate:false,downloadStatus:'idle'});
await useUpdaterStore.getState().startDownload();
assert.equal(useUpdaterStore.getState().downloadStatus,'downloaded');assert.ok(native.filename.endsWith('.exe'));
await useUpdaterStore.getState().installUpdate();assert.equal(revealed,true);
delete (globalThis as any).window.__TAURI_INTERNALS__;
releases=[{tag_name:'v9.0.0',body:'hash:20261021A',assets:[{name:'app.exe',browser_download_url:'https://packages.test/prefix/app.exe'}]}];
await assert.rejects(configuredRelease(),/有效更新/);
nav('Android x86','Linux i686');
assert.equal(platformAsset([{name:'app_arm64.apk',browser_download_url:'/arm64'}]),null);
assert.equal(platformAsset([{name:'app_arm64.apk',browser_download_url:'/arm64'},{name:'app_universal.apk',browser_download_url:'/universal'}])?.browser_download_url,'/universal');
// 同一发布里旧构建附件排在前面时，必须按构建号取最新的，不能取第一个匹配项
nav('Android arm64','Linux aarch64');
assert.equal(platformAsset([
  {name:'Answer_Test_v0.4.6_build20260101A_arm64.apk',browser_download_url:'/old'},
  {name:'Answer_Test_v0.4.6_build20261129C_arm64.apk',browser_download_url:'/new'},
])?.browser_download_url,'/new');
nav('Win32','Win32');
assert.equal(platformAsset([
  {name:'Answer_Test_v0.4.6_build20260101A_x64.exe',browser_download_url:'/old'},
  {name:'Answer_Test_v0.4.6_build20261129C_x64.exe',browser_download_url:'/new'},
])?.browser_download_url,'/new');
console.log('✓ 电脑服务不参与软件更新；仓库安装包下载不附带服务密钥；桌面原生下载及架构过滤正常');
assert.equal(compareBuildNumbers('261021','20261021'),0);
assert(compareBuildNumbers('261022','20261021')>0);
assert(compareBuildNumbers('20261020','261021')<0);
assert(compareBuildNumbers('261231','270101')<0);
assert(compareBuildNumbers('9','10')<0);
nav('Android arm64','Linux aarch64');
globalThis.fetch=(async()=>Response.json([{tag_name:currentTag,body:'hash:261021',assets:[{name:`Answer_Test_${currentTag}_build261021_arm64.apk`,browser_download_url:'https://example.test/app.apk'}]}])) as any;
assert.equal((await configuredRelease()).version_hash,'261021');
assert.equal((await checkUpdate()).hasUpdate,false);
globalThis.fetch=(async()=>Response.json([{tag_name:currentTag,body:'hash:20261121',assets:[{name:'app_arm64.apk',browser_download_url:'https://example.test/old.apk'}]}])) as any;
assert.equal((await checkUpdate()).hasUpdate,false,'更早日期的构建不能当作更新的安装包');
const buildDate = CURRENT_VERSION_HASH.slice(0, 8);
const nextDate = new Date(Date.UTC(Number(buildDate.slice(0, 4)), Number(buildDate.slice(4, 6)) - 1, Number(buildDate.slice(6, 8)) + 1));
const tomorrowBuild = nextDate.toISOString().slice(0, 10).replaceAll('-', '') + 'A';
const buildLetter = CURRENT_VERSION_HASH.at(-1)!;
const nextBuild = buildLetter === 'Z' ? tomorrowBuild : buildDate + String.fromCharCode(buildLetter.charCodeAt(0) + 1);
const serveBuild = (build: string) => {
  globalThis.fetch = async () => Response.json([{
    tag_name: currentTag, body: `hash:${build}`,
    assets: [{ name: `app_build${build}_arm64.apk`, browser_download_url: 'https://example.test/build.apk' }],
  }]);
};
serveBuild(tomorrowBuild);
assert.equal((await checkUpdate()).hasUpdate,true);
console.log('✓ 八位日期构建正常检查更新；兼容既有六位日期，同日不误报、跨日及跨年排序正确');
assert(compareBuildNumbers('20261121','20261121A')<0);
assert(compareBuildNumbers('20261121A','20261121B')<0);
assert(compareBuildNumbers('20261121Z','20261122')<0);
assert(compareBuildNumbers('261021B','20261021')>0);
assert.equal(compareBuildNumbers('20261121A','20261121a'),0);
serveBuild(CURRENT_VERSION_HASH);
assert.equal((await configuredRelease()).version_hash,CURRENT_VERSION_HASH);
assert.equal((await checkUpdate()).hasUpdate,false,'当前字母构建不能被当作更新的安装包');
serveBuild(nextBuild);
assert.equal((await checkUpdate()).hasUpdate,true);
console.log('✓ 构建号同日从 A 开始：同 A 不误报、同 B 更新，跨日仍更大，大小写等价');

store.getState().saveSource({id:'gitee-build',kind:'gitee',name:'Gitee',url:'https://gitee.com/test/repo',token:'',enabled:true});
globalThis.fetch = async input => {
  const url = new URL(String(input));
  if (url.host === 'api.github.com') return new Response(null, { status: 403 });
  assert.equal(url.href, 'https://gitee.com/api/v5/repos/test/repo/releases?per_page=100');
  return Response.json([{
    tag_name: currentTag, body: `hash:${CURRENT_VERSION_HASH}`,
    assets: [{ name: 'app_arm64.apk', browser_download_url: 'https://gitee.com/test/repo/releases/download/current/app.apk' }],
  }]);
};
assert.equal((await configuredRelease()).source, 'gitee');
assert.equal((await checkUpdate()).hasUpdate, false);
globalThis.fetch = async () => new Response(null, { status: 403 });
await assert.rejects(configuredRelease(), /GitHub：HTTP 403.*Gitee：HTTP 403/);
