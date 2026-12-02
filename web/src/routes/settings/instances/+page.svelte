<script lang="ts">
    import { onMount } from "svelte";
    import { goto } from "$app/navigation";
    import { defaultNavPage } from "$lib/subnav";

    onMount(() => {
        goto(defaultNavPage("settings"), { replaceState: true });
    });
</script>
