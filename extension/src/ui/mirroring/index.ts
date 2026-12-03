import { mount, unmount } from "svelte";
import MirroringPopup from "./MirroringPopup.svelte";

const target = document.getElementById("root");
if (target) {
    const mirroringPopup = mount(MirroringPopup, { target });
    window.addEventListener("beforeunload", () => {
        unmount(mirroringPopup);
    });
}
