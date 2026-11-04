package xyz.chatboxapp.ce;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

@CapacitorPlugin(name = "GenerationBackground")
public class GenerationBackgroundPlugin extends Plugin {
    // Accessed on the main thread, together with the service lifecycle.
    private final Set<String> requests = new HashSet<>();

    @PluginMethod
    public void begin(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            String id = UUID.randomUUID().toString();
            try {
                GenerationService.acquire(getContext(), id);
                requests.add(id);
                JSObject result = new JSObject();
                result.put("id", id);
                call.resolve(result);
            } catch (RuntimeException error) {
                // Android may deny a start if the user has already left the app.
                call.reject("Could not protect background generation", error);
            }
        });
    }

    @PluginMethod
    public void end(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            String id = call.getString("id");
            if (requests.remove(id)) {
                GenerationService.release(id);
            }
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        // A destroyed WebView cannot finish its generations. Do not leave a
        // notification or wake lock running on behalf of those requests.
        for (String id : requests) {
            GenerationService.release(id);
        }
        requests.clear();
        super.handleOnDestroy();
    }
}
