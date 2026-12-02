// The words a suggested password is made from: plain ones, easy to spell,
// read out and type, in lower case. Our own list, with over a thousand
// words, so four drawn from it are about as hard to guess as eight random
// letters and numbers, and far easier to remember. A word listed twice is
// kept once.
//
// No imports, so anything may load it.

export const WORDS: readonly string[] = `
able acid acorn actor adult agent alarm album alert alley almond amber angle
ankle apple apron arch arena arrow atlas attic aunt autumn award axis badge
bagel baker balcony ballet bamboo banana band banjo barley barn barrel basin
basket bath beach bead beak beam bean bear beard beaver bed beech beetle bell
belt bench berry bike bird biscuit bison blade blanket blaze blend blossom
blue board boat body bolt bone bonnet book boot border bottle boulder bowl
box branch brass bread breeze brick bridge brook broom brush bubble bucket
bud buffalo bugle bulb bundle bunny burrow bush butter button cabin cable
cactus cake calf camel camera camp canal candle candy canoe canvas canyon
cape car card cargo carpet carrot cart castle cat cave cedar celery cellar
cello cereal chain chair chalk cheese cherry chess chest chick chimney chin
chorus cider cinema circle city clam clay cliff clock cloud clover coast
coat cobweb cocoa coconut coffee coin comet compass cookie copper coral cord
corn cottage cotton couch cousin cove cradle crane crayon cream creek cress
cricket crow crown crumb crust cube cup cupboard curtain cushion daisy dance
dawn deer delta desert desk dew diary dinner dish diver dock dolphin dome
donkey door dove dragon drawer dream dress drift drum duck dune dust eagle
earth easel echo edge eel egg elbow elder elk ember engine envelope fable
fabric falcon farm feast feather fence fern ferry fiddle field fig film
finch fire fish flag flame flask fleece flint flock flower flute foam fog
folder forest fork fossil fountain fox frame frost fruit fudge garden garlic
gate gecko gem giant ginger giraffe glacier glass globe glove goat gold
goose gorge grain grape grass gravel gravy green grove guitar gull habit
hall hammer hamster hand harbour harp harvest hat hawk hazel heart hedge
helmet herb heron hill hive hobby honey hoof hook horizon horn horse hotel
house husky ice icicle idea igloo inch ink island ivory ivy jacket jam jar
jasmine jelly jewel jigsaw journal judge jug juice jungle kayak kettle key
kidney king kite kitten kiwi knee knot koala label lace ladder ladle lake
lamb lamp lantern larch lark lava lawn leaf lemon lens letter lettuce lily
lime linen lion lizard llama lobster locket lodge loft lotus lunch lynx
magnet mango map maple marble market marsh mask meadow medal melon menu
mesa meteor milk mill mint mirror mitten mole monk moon moose moss moth
motor mouse mouth mule muffin mural museum mushroom music nail napkin
nectar needle nest net nickel noodle north notch novel nut oak oar oasis
ocean octave olive onion opal orange orbit orchard organ otter oven owl
oyster paddle page paint palace palm pancake panda paper parade parcel park
parrot pasta path peach peak peanut pear pearl pebble pecan pedal pelican
pen pencil penguin pepper piano pickle picnic pier pigeon pillow pilot pine
pipe pirate pizza plank planet plate plum pocket poem polar pond pony poppy
porch potato pottery prism pudding puffin pump pumpkin puppet puzzle quail
quartz queen quill quilt rabbit raccoon radar radio raft rain raisin rake
ranch raven reed reef ribbon rice ridge ring river road robin rocket roof
room root rope rose ruby rug ruler saddle sail salad salmon salt sand
sandal satin sauce saucer scarf school scone scroll sea seal seed shadow
shark sheep shelf shell shield ship shirt shoe shore shovel shrub silk
silver sink skate sketch ski skirt sky sled slipper sloth snail snow soap
sock sofa soil soup spade spark sparrow spice spider spinach sponge spoon
spring spruce square squash stable stage stair stamp star statue steam stem
stick stone stool storm stove straw stream street string sugar suit summer
sun swan sweater swing sword syrup table tablet tadpole tail tea teapot
temple tent thimble thistle thread throne thumb ticket tide tiger tile
timber toast toffee tomato tongue tool tooth torch tortoise towel tower toy
track tractor trail train tray treasure tree trophy trout truck trumpet
trunk tulip tuna tunnel turkey turnip turtle twig umbrella valley vase
velvet vest village vine violin volcano wagon waffle wall walnut walrus wand
wave wax weasel whale wheat wheel whistle willow window wing winter wizard
wolf wool worm wreath yacht yarn yogurt zebra zero zipper
acre adder alder anchor anvil aspen bay bayou beacon birch bluff bobcat
bonfire bramble brine bronze buckle bunting burner cairn canopy carp
cashew catkin chapel charm chime cinder citrus clamp clasp cloak cobalt
cobble comb copse cork cowbell crater crocus cumin dahlia dairy damson
dart denim dial dingo dipper ditch dragonfly drizzle dusk easter elm emu
fennel ferret fjord flannel flax float forge fresco fringe gable galaxy
gannet garnet geyser glade glen glider gnome gong gopher gourd granite
grotto gully hamlet hatch hearth heath helix hemp hinge hollow holly
hornet husk iris jade jetty juniper kelp kernel kestrel kiln kipper ladybird
lagoon latch lattice laurel ledge lilac linnet loaf locust loom lupin
magpie mallet manor mantle marigold marten mast meringue mica midge mimosa
minnow moat mocha monsoon mosaic muslin myrtle nettle newt nook nutmeg
oatmeal ochre onyx orchid osprey paisley pansy papaya parsnip pastry
pebbles pepper petal pewter pheasant pine plover pollen poplar porridge
puddle quarry quince radish rapids reindeer relish rhubarb ripple rowan
saffron sage salsa sapling sardine scallop sequin sherbet shrimp sienna
sleet slate sorbet spire sprout stoat summit swallow tabby tandem tapir
teal terrace thatch thrush thyme tinsel topaz toucan trellis truffle tundra
tweed umber urchin vanilla vapour vellum violet vole walnut warbler
waterfall wattle weaver wicker wigwam wren yarrow yew zinnia
apricot avocado badger beetroot bluebell boxwood brownie buttercup cabbage
caramel cardigan carnation catfish chestnut chipmunk clementine cloudy
cobbler compost cornflower crumble cupcake custard daffodil dandelion
dumpling elderberry flapjack foxglove gingerbread gooseberry hazelnut
hedgehog honeybee hummingbird jellyfish kingfisher lavender lemonade
macaroon marmalade meadowlark mulberry nightingale pancakes peppermint
pinecone pistachio plimsoll primrose raspberry rosemary seashell snowdrop
starfish strawberry sunflower tangerine teacup thunder toadstool walrus
watercress woodpecker
afloat amble ample aqua artful bashful basic beaming blithe bold brave
breezy bright brisk bubbly busy calm candid careful cheery chilly chirpy
civil clever cosy crisp curly daring dainty dapper deep eager early easy
fancy fast fluffy fond fresh friendly frosty gentle giddy glad gleaming
glossy golden grand happy hardy hearty helpful honest humble jolly joyful
keen kind lively lofty loyal lucky lush mellow merry mighty mild misty
modest neat nimble noble polite proud quick quiet rapid ready rosy royal
rustic shiny silky simple sleepy smooth snug soft solid sparkly speedy
spry steady sturdy sunny swift tame tidy tiny tranquil trusty velvety
vivid warm wavy wise witty woolly zesty
`
  .split(/\s+/)
  .filter((word, at, all) => word !== '' && all.indexOf(word) === at);
