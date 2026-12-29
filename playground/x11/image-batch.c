// SPDX-License-Identifier: MIT
// A small GIMP 2.10 batch procedure, using only the public libgimp API.
#include <libgimp/gimp.h>
#include <stdio.h>
#include <string.h>

static void query(void) {
    static const GimpParamDef args[] = {
        {GIMP_PDB_INT32, "run-mode", "Run mode"},
        {GIMP_PDB_STRING, "command", "image or quit"}
    };
    gimp_install_procedure("plug-in-wasys-image", "Image smoke test", "Check an RGB image",
                           "Wasys", "Wasys", "2026", NULL, NULL, GIMP_PLUGIN,
                           G_N_ELEMENTS(args), 0, args, NULL);
}
static void run(const gchar *name, gint argc, const GimpParam *argv, gint *n, GimpParam **ret) {
    static GimpParam status;
    (void)name;
    *ret = &status;
    *n = 1;
    status.type = GIMP_PDB_STATUS;
    status.data.d_status = GIMP_PDB_EXECUTION_ERROR;
    if (argc != 2 || !argv[1].data.d_string) return;
    if (!strcmp(argv[1].data.d_string, "quit")) {
        gint count;
        GimpParam *reply = gimp_run_procedure("gimp-quit", &count, GIMP_PDB_INT32, 1, GIMP_PDB_END);
        if (reply && count > 0 && reply[0].type == GIMP_PDB_STATUS &&
            reply[0].data.d_status == GIMP_PDB_SUCCESS)
            status.data.d_status = GIMP_PDB_SUCCESS;
        else
            fputs("GIMP_QUIT_FAILED\n", stderr);
        if (reply) gimp_destroy_params(reply, count);
        return;
    }
    if (strcmp(argv[1].data.d_string, "image")) return;
    gint32 image = gimp_image_new(64, 48, GIMP_RGB);
    if (image < 0) return;
    const gint width = gimp_image_width(image);
    const gint height = gimp_image_height(image);
    gint32 layer = gimp_layer_new(image, "demo", width, height, GIMP_RGB_IMAGE, 100, GIMP_LAYER_MODE_NORMAL);
    guchar rgb[3] = {19, 117, 209};
    gint channels = 0;
    guchar *pixel = NULL;
    if (layer >= 0 && gimp_image_insert_layer(image, layer, -1, 0) &&
        gimp_drawable_set_pixel(layer, 4, 5, 3, rgb))
        pixel = gimp_drawable_get_pixel(layer, 4, 5, &channels);
    guchar readback[3] = {0, 0, 0};
    if (pixel && channels == 3) memcpy(readback, pixel, sizeof readback);
    const gboolean matches = pixel && channels == 3 && !memcmp(readback, rgb, sizeof rgb);
    g_free(pixel);
    if (gimp_image_delete(image) && width == 64 && height == 48 && matches) {
        fprintf(stderr, "GIMP_IMAGE=%dx%d RGB=%u,%u,%u DELETED\n", width, height,
                (unsigned)readback[0], (unsigned)readback[1], (unsigned)readback[2]);
        status.data.d_status = GIMP_PDB_SUCCESS;
    }
}
const GimpPlugInInfo PLUG_IN_INFO = {NULL, NULL, query, run};
MAIN()
