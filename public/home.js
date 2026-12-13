// インストールしたアプリの入口。このブラウザに鍵がある部屋だけを出す（サーバーには何も問い合わせない）
import { knownRooms } from "/app.js";

function show() {
  const rooms = knownRooms();
  if (rooms.length === 1) return location.replace(`/r/${rooms[0].id}`);
  const list = document.querySelector("#list");
  document.querySelector("#none").hidden = rooms.length > 0;
  list.hidden = !rooms.length;
  if (rooms.length) document.title = "talkrr";
  list.replaceChildren(...rooms.map(({ id, name }) => {
    const a = document.createElement("a");
    a.href = `/r/${id}`;
    a.textContent = name || "（入室すると名前が出ます）";
    return a;
  }));
}
show();
// 「戻る」で戻った時に、増えた部屋や消えた部屋を反映する
addEventListener("pageshow", (e) => { if (e.persisted) show(); });
