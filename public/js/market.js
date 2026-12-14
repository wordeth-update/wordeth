/**
 * The market page: if the visitor is signed in, show their balance, plan
 * and earnings above the cards. Everything else on the page is plain links.
 */
(function () {
    var token = null;
    try { token = localStorage.getItem('authToken'); } catch (e) { token = null; }
    if (!token) return;
    var headers = { 'Authorization': 'Bearer ' + token };
    var $ = function (id) { return document.getElementById(id); };
    var money = function (n) { return '$' + Number(n || 0).toFixed(2); };
    Promise.all([
        fetch(apiUrl('/api/tokens/balance'), { headers: headers }).then(function (r) { return r.ok ? r.json() : null; }),
        fetch(apiUrl('/api/access/me'), { headers: headers }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
    ]).then(function (res) {
        var b = res[0]; var a = res[1] && res[1].access;
        if (!b) return;
        $('marketBalance').textContent = Number(b.tokenBalance || 0).toLocaleString();
        $('marketEarned').textContent = Number(b.tokenEarnings || 0).toLocaleString();
        $('marketEarnedValue').textContent = money(b.earningsValue);
        $('marketPlan').textContent = a && a.isUserPlus ? 'User+ is on this account' : 'No User+ yet';
        $('marketStats').hidden = false;
    }).catch(function () { /* the cards still work */ });
})();
