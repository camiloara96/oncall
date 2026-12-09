/* On-Call service worker: opens the app with no signal.
   The page itself is network-first (so updates show up right away); Firebase code and fonts are cached. */
var CACHE='oncall-v1';
self.addEventListener('install',function(e){self.skipWaiting();e.waitUntil(caches.open(CACHE).then(function(c){return c.addAll(['./','./index.html']).catch(function(){});}));});
self.addEventListener('activate',function(e){e.waitUntil(caches.keys().then(function(ks){return Promise.all(ks.filter(function(k){return k!==CACHE;}).map(function(k){return caches.delete(k);}));}).then(function(){return self.clients.claim();}));});
self.addEventListener('fetch',function(e){
  var req=e.request;if(req.method!=='GET')return;var url=new URL(req.url);
  if(req.mode==='navigate'||(url.origin===location.origin&&/\/(index\.html)?$/.test(url.pathname))){
    e.respondWith(fetch(req).then(function(r){var c=r.clone();caches.open(CACHE).then(function(ca){ca.put('./index.html',c);});return r;}).catch(function(){return caches.match('./index.html').then(function(m){return m||caches.match('./');});}));return;}
  if(/(^|\.)gstatic\.com$/.test(url.hostname)&&/firebasejs/.test(url.pathname)||url.hostname==='fonts.googleapis.com'||url.hostname==='fonts.gstatic.com'||(url.origin===location.origin&&/\.(png|json)$/.test(url.pathname))){
    e.respondWith(caches.match(req).then(function(m){var net=fetch(req).then(function(r){if(r&&(r.ok||r.type==='opaque')){var c=r.clone();caches.open(CACHE).then(function(ca){ca.put(req,c);});}return r;}).catch(function(){return m;});return m||net;}));}
});
