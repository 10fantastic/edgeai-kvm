#include <linux/module.h>
#include <linux/platform_device.h>
#include <linux/of.h>
static struct platform_device *card;
static int __init audio_init(void) {
 struct device_node *np=of_find_node_by_path("/hdmiin-sound");
 int ret;
 if(!np) return -ENODEV;
 card=platform_device_alloc("ipkvm-hdmiin", PLATFORM_DEVID_NONE);
 if(!card){of_node_put(np);return -ENOMEM;}
 card->dev.of_node=np;
 ret=platform_device_add(card);
 if(ret){platform_device_put(card);card=NULL;}
 return ret;
}
static void __exit audio_exit(void){platform_device_unregister(card);}
module_init(audio_init);module_exit(audio_exit);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Register existing HDMI input sound card without changing boot DT");
