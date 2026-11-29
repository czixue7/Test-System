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
store.getState().saveSource({id:'packages',kind:'service',name:'软件包',url:'https://packages.test/prefix',token:'package-test-token-1234',enabled:true});
let releases:any[]=[
  {version:nextPatch,versionHash:'2026102101',assets:[{name:`app_v${nextPatch}_build2026102101_arm64.apk`,browser_download_url:'/files/p/app.apk'}]},
  {version:'0.5.0',versionHash:'9',assets:[{name:'app_v0.5.0_build9_x64.exe',browser_download_url:'/files/p/app.exe'}]},
];
globalThis.fetch=(async(url:any,init:any)=>{
  assert.equal(String(url),'https://packages.test/prefix/app-update.json');
  assert.equal(init.headers.Authorization,'Bearer package-test-token-1234');
  return Response.json(releases);
}) as any;
let result=await configuredRelease();
assert.equal(result.latest_version,nextPatch);assert.equal(result.version_hash,'2026102101');
assert.equal(result.assets[0].browser_download_url,'https://packages.test/prefix/files/p/app.apk');
assert.equal((await checkUpdate()).hasUpdate,true);
nav('Windows NT 10.0; Win64; x64','Win32');
result=await configuredRelease();assert.equal(result.latest_version,'0.5.0');assert.equal(result.version_hash,'9');
// Downloading from a desktop service must use native auth rather than window.open.
let native:any;
let revealed=false;
(globalThis as any).window.__TAURI_INTERNALS__={transformCallback:()=>1,invoke:async(command:string,args:any)=>{
  if(command==='install_apk') {
    assert.ok(args.apkPath.startsWith('C:\\Downloads\\app-update-'));
    revealed=true;return '已尝试打开下载目录，请关闭当前程序后手动安装或替换便携版';
  }
  assert.equal(command,'download_apk');native=args;return `C:\\Downloads\\${args.filename}`;
}};
await downloadApk(result.assets[0].browser_download_url,'app.exe');
assert.equal(native.bearerToken,'package-test-token-1234');
useUpdaterStore.setState({updateInfo:{hasUpdate:true,latestVersion:'0.5.0',downloadUrl:result.assets[0].browser_download_url,assetName:result.assets[0].name,versionHash:'9'},downloadedFilePath:'',checkingUpdate:false,downloadStatus:'idle'});
await useUpdaterStore.getState().startDownload();
assert.equal(useUpdaterStore.getState().downloadStatus,'downloaded');assert.ok(native.filename.endsWith('.exe'));
await useUpdaterStore.getState().installUpdate();assert.equal(revealed,true);
delete (globalThis as any).window.__TAURI_INTERNALS__;
releases=[{version:'9.0.0',versionHash:'123',assets:[{name:'app.exe',browser_download_url:'https://outside.test/app.exe'}]}];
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
console.log('✓ 服务台更新：平台独立选版本、任意数字构建号、相对路径前缀、鉴权下载、桌面原生下载、越界地址拒绝、架构过滤');
assert.equal(compareBuildNumbers('261021','20261021'),0);
assert(compareBuildNumbers('261022','20261021')>0);
assert(compareBuildNumbers('20261020','261021')<0);
assert(compareBuildNumbers('261231','270101')<0);
assert(compareBuildNumbers('9','10')<0);
nav('Android arm64','Linux aarch64');
store.getState().deleteSource('packages');
store.getState().saveSource({id:'github-build',kind:'github',name:'GitHub',url:'https://github.com/test/repo',token:'',enabled:true});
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
